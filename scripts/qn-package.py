#!/usr/bin/env python3
"""在 Windows 构建 QingCode Next，把校验后的安装包和 APK 取回当前项目，并附上本机编译的 Hub 部署包。"""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from uuid import uuid4

# 不在源码目录留下 __pycache__。
sys.dont_write_bytecode = True
from package_hub import package_hub  # noqa: E402


ROOT = Path(__file__).resolve().parent.parent
BUILD_PEER = "windows-91295"
TRANSFER_WORKSPACE = "qn-transfer:"
BASE_VERSION = r"\d+\.\d+\.\d+"


def run(command, *, capture=False):
    return subprocess.run(command, cwd=ROOT, check=True, stdout=subprocess.PIPE if capture else None,
                          encoding="utf-8", errors="replace").stdout


def build_remote(args, branch, commit, transfer):
    channel = "stable" if args.stable else "beta"
    remote = {"BRANCH": branch, "COMMIT": commit, "TARGET": args.target,
              "CHANNEL": channel, "VARIANT": "offline" if args.offline else "standard",
              "BASE_VERSION": args.base_version or "", "TRANSFER": transfer}
    server = os.environ.get("QINGCODE_HUB_SERVER", "").strip()
    if server:
        if not re.fullmatch(r"[A-Za-z0-9_-]{47,400}", server):
            raise ValueError("QINGCODE_HUB_SERVER requires a server profile without credentials")
        raw = base64.urlsafe_b64decode(server + "=" * (-len(server) % 4))
        if not int.from_bytes(raw[:2], "big") or not re.fullmatch(rb"[a-zA-Z0-9.:-]{1,253}", raw[34:]):
            raise ValueError("Invalid Hub port or host in QINGCODE_HUB_SERVER")
        remote["HUB_SERVER"] = server
    repository = os.environ.get("QINGCODE_GITEE_RELEASE_REPOSITORY", "").strip()
    if repository:
        if not re.fullmatch(r"[A-Za-z0-9_][\w.-]*/[A-Za-z0-9_][\w.-]*", repository, re.ASCII):
            raise ValueError("QINGCODE_GITEE_RELEASE_REPOSITORY must have the form owner/repo")
        remote["GITEE_REPOSITORY"] = repository
    command = ["agent-cli-x", "exec", BUILD_PEER, "--cwd", TRANSFER_WORKSPACE,
               "--timeout", "1800", "--detach", "--json"]
    for key, value in remote.items():
        command.extend(("--env", f"QN_PACKAGE_{key}={value}"))
    command.extend(("--script", str(ROOT / "scripts/qn-package-remote.ps1")))
    job = json.loads(run(command, capture=True))["job_id"]
    print(f"Windows 构建任务 {job}，源提交 {commit[:8]}，传输目录 {TRANSFER_WORKSPACE}{transfer}", flush=True)

    marker = "QN_PACKAGE_READY "
    version = ""
    command = ["agent-cli-x", "job", "logs", BUILD_PEER, job, "--follow", "--full"]
    with subprocess.Popen(command, cwd=ROOT, stdout=subprocess.PIPE, encoding="utf-8", errors="replace") as process:
        for line in process.stdout:
            print(line, end="", flush=True)
            if line.startswith(marker):
                version = line[len(marker):].strip()
        if process.wait():
            raise subprocess.CalledProcessError(process.returncode, command)

    expected = BASE_VERSION if args.stable else BASE_VERSION + r"-beta\.\d+"
    if not re.fullmatch(expected, version):
        raise ValueError("构建任务未报告符合所选渠道的版本")
    return version


def file_hash(path):
    digest = hashlib.sha256()
    with path.open("rb") as artifact:
        while chunk := artifact.read(1024 * 1024):
            digest.update(chunk)
    return f"{digest.hexdigest()}  {path.name}"


def store_artifacts(staged, release, version, names):
    manifest = staged / "SHA256SUMS"
    hashes = []
    for name in names:
        path = staged / name
        if not path.stat().st_size:
            raise ValueError(f"产物为空：{name}")
        hashes.append(file_hash(path))
    if hashes != manifest.read_text(encoding="ascii").splitlines():
        raise ValueError("本机产物与 SHA256SUMS 不匹配")

    # 同文件系统内放置文件，不覆盖已有产物，最后放入校验清单表示整版齐全。
    published = []
    try:
        for name in names:
            destination = release / name
            destination.hardlink_to(staged / name)
            published.append(destination)
        (release / f"SHA256SUMS-{version}.txt").hardlink_to(manifest)
    except BaseException:
        for path in published:
            path.unlink()
        raise


def retrieve(version, target, transfer, commit, offline=False):
    release = ROOT / "release"
    release.mkdir(parents=True, exist_ok=True)
    names = []
    if target != "android":
        suffix = "-offline" if offline else ""
        names.append(f"QingCode-Next-{version}-x64{suffix}.exe")
    if target != "desktop":
        names.append(f"QingCode-Next-{version}-android.apk")
    with tempfile.TemporaryDirectory(prefix=".qn-package-", dir=release) as work:
        staged = Path(work)
        for name in [*names, "SHA256SUMS"]:
            run(["agent-cli-x", "get", BUILD_PEER, f"{TRANSFER_WORKSPACE}{transfer}/{name}", str(staged / name)])
        if target == "all":
            hub = package_hub(version, staged, commit)
            names += hub
            # Hub 用户在 Linux 上用 sha256sum 校验，清单统一使用 LF。
            manifest = staged / "SHA256SUMS"
            lines = [*manifest.read_text(encoding="ascii").splitlines(), *(file_hash(staged / name) for name in hub)]
            manifest.write_bytes(("\n".join(lines) + "\n").encode("ascii"))
        store_artifacts(staged, release, version, names)
    run(["node", str(ROOT / "apps/desktop/build/release-retention.mjs")])
    print(f"已取回并校验 {version}，产物位于 {release}")


def use_utf8_output():
    # 输出被重定向到文件或管道时，Windows 上 Python 按本地代码页（如 cp1252）编码，
    # 打印中文会抛 UnicodeEncodeError；它是 ValueError 的子类，会在已派发远程构建后被当成打包失败。
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def main():
    use_utf8_output()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", nargs="?", choices=("all", "desktop", "android"), default="all",
                        help="构建目标，默认 all（Windows、Android 和 Hub 部署包）")
    parser.add_argument("--offline", action="store_true", help="集成版附带 Linux x64 glibc 和 Windows x64 远端专用 Node，默认标准版")
    parser.add_argument("--stable", action="store_true", help="打正式版，默认 beta（BT）")
    parser.add_argument("--base-version", help="指定基础版本 X.Y.Z，默认沿用归档中的基础版本")
    parser.add_argument("--remote-only", action="store_true", help="仅保留构建机产物，默认取回本机。不含 Hub 部署包")
    args = parser.parse_args()
    if args.offline and args.target == "android":
        parser.error("--offline 仅适用于 desktop 或 all")
    if args.base_version and not re.fullmatch(BASE_VERSION, args.base_version):
        parser.error("--base-version 必须为 X.Y.Z")
    if args.target == "all" and not args.remote_only and not shutil.which("go"):
        parser.error("编译 Hub 部署包需要在本机安装 Go 1.22 或更新版本")

    transfer = f"qn-package-{uuid4().hex[:12]}"
    try:
        branch = run(["git", "symbolic-ref", "--short", "HEAD"], capture=True).strip()
        commit = run(["git", "rev-parse", "HEAD"], capture=True).strip()
        version = build_remote(args, branch, commit, transfer)
        if args.remote_only:
            print(f"{version} 已保存在构建机 {TRANSFER_WORKSPACE}{transfer}")
        else:
            retrieve(version, args.target, transfer, commit, args.offline)
        if args.stable:
            print("插件下载清单：https://github.com/Fracizz/QingCode/blob/next/docs/plugin-downloads.md")
    except (OSError, subprocess.CalledProcessError, ValueError, KeyError) as error:
        print(f"打包未完成：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
