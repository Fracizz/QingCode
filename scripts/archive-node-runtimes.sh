#!/usr/bin/env bash
# 在 GitHub Actions 中按 Node 版本归档。已有文件不覆盖，客户端仍按随应用发布的摘要校验。
set -euo pipefail
pins=apps/desktop/src/shared/nodeRuntimes.json
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

versions=$(jq -er '[.[].version] | unique[]' "$pins")
for version in $versions; do
  tag="node-runtime-$version"
  existing=true
  if ! assets=$(gh release view "$tag" --json assets --jq '.assets'); then
    existing=false
    assets='[]'
  fi
  files=()
  jq -er --arg v "$version" 'to_entries[] | select(.value.version == $v) | [.key, .value.archiveSha256] | @tsv' "$pins" > "$work/list"
  while read -r platform expected; do
    ext=tar.gz
    if [[ "$platform" == win-* ]]; then ext=zip; fi
    name="node-$version-$platform.$ext"
    prior=$(jq -r --arg name "$name" '.[] | select(.name == $name) | .digest // "present"' <<< "$assets")
    if [[ -n "$prior" ]]; then
      if [[ "$prior" != "present" && "$prior" != "sha256:$expected" ]]; then
        echo "Unexpected GitHub digest for $name" >&2
        exit 1
      fi
      continue
    fi
    curl --fail --silent --show-error --retry 3 --max-time 300 --output "$work/$name" "https://nodejs.org/dist/$version/$name"
    printf '%s  %s\n' "$expected" "$work/$name" | sha256sum -c -
    files+=("$work/$name")
  done < "$work/list"
  if (( ${#files[@]} == 0 )); then continue; fi
  if [[ "$existing" == true ]]; then
    gh release upload "$tag" "${files[@]}"
  else
    gh release create "$tag" "${files[@]}" --target "$GITHUB_SHA" --latest=false --prerelease \
      --title "Node.js $version · QingCode SSH" \
      --notes "QingCode SSH runtime archives from https://nodejs.org/dist/$version/ (upstream licenses included)."
  fi
done
