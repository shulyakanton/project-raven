#!/bin/zsh
# Builds raven-eventkit with an embedded Info.plist (needed for TCC prompts)
# and installs it to ~/.local/bin. Ad-hoc signed.
set -e
cd "${0:A:h}"
mkdir -p ~/.local/bin
swiftc -O -o ~/.local/bin/raven-eventkit main.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
codesign -s - -f -i ru.shulyak.raven-eventkit ~/.local/bin/raven-eventkit
echo "installed ~/.local/bin/raven-eventkit"
