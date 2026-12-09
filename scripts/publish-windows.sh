#!/bin/sh
# Publishes one version's Windows build to the update feed and usegui.com/download, the way
# scripts/release.sh does for the Mac build and scripts/publish-linux.sh does for Linux.
# .github/workflows/release-windows.yml runs it once the signed installer is built and checked:
#
#   sh scripts/publish-windows.sh <folder> <version>
#
# <folder> holds what electron-builder wrote for Windows x64: Gui-<version>-x64-setup.exe,
# Gui-<version>-x64-setup.exe.blockmap and the update feeds (<channel>.yml; a stable release also
# writes alpha.yml and beta.yml).
#
# It uploads to the gui-releases R2 bucket through R2's S3 API, with curl. CLOUDFLARE_ACCOUNT_ID
# names the account; R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY come from the same Cloudflare
# account API token limited to gui-releases that scripts/publish-linux.sh uses.
set -eu
cd "$(dirname "$0")/.."

fail() {
  echo "$1" >&2
  exit 1
}

usage="usage: publish-windows.sh <folder> <version>"
dir=$(cd "${1:?$usage}" && pwd)
version=${2:?$usage}
for name in CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
  eval "[ -n \"\${$name:-}\" ]" || fail "$name isn't set. It's needed to upload to R2."
done
bucket=gui-releases
# Where the worker serves the bucket (publish.url in electron-builder.yml).
site=https://usegui.com/releases
case "$version" in
  *-*) channel=$(echo "${version#*-}" | sed 's/\..*//') ;;
  *) channel=latest ;;
esac

installer="Gui-$version-x64-setup.exe"
blockmap="$installer.blockmap"
for file in "$installer" "$blockmap"; do
  [ -f "$dir/$file" ] || fail "$dir has no $file."
done
# A stable release also writes alpha.yml and beta.yml (generateUpdatesFilesForAllChannels).
feeds=
for feed in "$dir"/*.yml; do
  [ -f "$feed" ] || continue
  case "$(basename "$feed")" in
    builder-*.yml) continue ;;
  esac
  feeds="$feeds $feed"
done
[ -f "$dir/$channel.yml" ] || fail "$dir has no $channel.yml."
for feed in $feeds; do
  grep -qxF "version: $version" "$feed" || fail "$(basename "$feed") doesn't name $version."
  grep -qF "$installer" "$feed" || fail "$(basename "$feed") doesn't name $installer."
done

# The Mac release publishes its feed before it tags a version, so a Windows build follows the
# Mac's newest release on its channel and never another: re-running an older tag would put
# copies already updated past it back on that version.
# Asked again before the /download copies and the feeds: a newer release may have published while
# this one uploaded.
newest_mac() {
  curl -fsS --max-time 60 "$site/$channel-mac.yml" | grep -qxF "version: $version" ||
    fail "$site/$channel-mac.yml doesn't name $version, so the Windows build of $version isn't published. Windows follows the newest Mac release on its channel."
}
newest_mac

# One PUT per file (R2 takes up to 5 GiB that way), signed with SigV4. curl can't hash a body it
# streams from a file, so the payload is sent unsigned; TLS still covers it. The credentials go to
# curl on stdin, not in its arguments, so they never show in the process list.
endpoint=https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com
put() {
  printf 'user = "%s:%s"\n' "$R2_ACCESS_KEY_ID" "$R2_SECRET_ACCESS_KEY" |
    curl -K - -sS --fail-with-body --connect-timeout 30 --retry 3 \
      --aws-sigv4 aws:amz:auto:s3 \
      -H "content-type: $3" -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' \
      -T "$2" "$endpoint/$bucket/$1" ||
    fail "Uploading $1 to R2 failed."
}

put "$installer" "$dir/$installer" application/vnd.microsoft.portable-executable
put "$blockmap" "$dir/$blockmap" application/octet-stream
# NSIS differential updates fetch byte ranges of the new installer using the blockmap, like the
# Mac zip (scripts/release.sh). Nothing points at these files yet.
ranged=$(curl -s -o /dev/null -w '%{http_code}' -r 0-0 --max-filesize 1024 --max-time 60 "$site/$installer" || true)
[ "$ranged" = 206 ] ||
  fail "usegui.com/releases answers a Range request with $ranged, not 206, so an update would download the whole installer many times. Only the versioned files are uploaded."

newest_mac
# The copies usegui.com/download serves: each channel's newest, and for a stable release the
# newest of all (Gui-x64-setup.exe), which /download prefers once it exists.
put "Gui-$channel-x64-setup.exe" "$dir/$installer" application/vnd.microsoft.portable-executable
if [ "$channel" = latest ]; then
  put "Gui-x64-setup.exe" "$dir/$installer" application/vnd.microsoft.portable-executable
fi

# Last, so installed copies only see the version once its files are there.
newest_mac
for feed in $feeds; do
  put "$(basename "$feed")" "$feed" text/yaml
done
# Read each feed back the way an installed copy does.
for feed in $feeds; do
  curl -fsS --max-time 60 "$site/$(basename "$feed")" | grep -qxF "version: $version" ||
    fail "$site/$(basename "$feed") doesn't name $version after the upload. The files are in the bucket. Find out why before running this again."
done
echo "Published Gui $version for Windows: https://usegui.com/download"
