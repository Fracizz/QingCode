#!/usr/bin/env python3
"""从指定提交交叉编译 QingCode Hub，生成 Linux x64 与 arm64 部署包。"""

import gzip
import io
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parent.parent
TARGETS = {"x64": "amd64", "arm64": "arm64"}
# 部署所需文件与二进制放在同一目录，解压后可直接运行或用 Docker Compose 构建镜像。
DEPLOY_FILES = ("README.md", "Dockerfile", ".dockerignore", "compose.yaml", "compose.domain.yaml")


def artifact_names(version):
    return [f"QingCode-Next-{version}-hub-linux-{arch}.tar.gz" for arch in TARGETS]


def write_package(path, folder, files, timestamp):
    # 固定时间、属主和顺序，同一提交重复打包内容一致；在 Windows 上也要写入可执行权限。
    with path.open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=timestamp) as zipped, \
            tarfile.open(fileobj=zipped, mode="w", format=tarfile.PAX_FORMAT) as package:
        for name, content in files:
            info = tarfile.TarInfo(f"{folder}/{name}")
            info.size = len(content)
            info.mode = 0o755 if name == "hub" else 0o644
            info.mtime = timestamp
            package.addfile(info, io.BytesIO(content))


def package_hub(version, output, commit="HEAD"):
    git = ["git", "-c", "core.autocrlf=false"]
    timestamp = int(subprocess.check_output([*git, "show", "-s", "--format=%ct", commit], cwd=ROOT))
    archive = subprocess.check_output([*git, "archive", "--format=tar", commit, "apps/hub"], cwd=ROOT)
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="qn-hub-") as work:
        with tarfile.open(fileobj=io.BytesIO(archive)) as source:
            source.extractall(work, filter="data")
        hub = Path(work) / "apps/hub"
        deploy = [(name, (hub / name).read_bytes()) for name in DEPLOY_FILES]
        for goarch, name in zip(TARGETS.values(), artifact_names(version)):
            binary = Path(work) / f"hub-{goarch}"
            subprocess.run(["go", "build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", str(binary), "."],
                           cwd=hub, check=True, env={**os.environ, "CGO_ENABLED": "0", "GOOS": "linux", "GOARCH": goarch})
            write_package(output / name, name.removesuffix(".tar.gz"), [("hub", binary.read_bytes()), *deploy], timestamp)
    return artifact_names(version)


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4) or not re.fullmatch(r"\d+\.\d+\.\d+(-beta\.\d+)?", sys.argv[1]):
        sys.exit("用法：python scripts/package_hub.py <X.Y.Z[-beta.N]> <输出目录> [提交]")
    for artifact in package_hub(sys.argv[1], Path(sys.argv[2]).resolve(), *sys.argv[3:]):
        print(artifact)
