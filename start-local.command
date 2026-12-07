#!/bin/zsh
set -e
cd "${0:A:h}"
# Avoid scanning unrelated system GStreamer plugins during capture startup.
export GST_PLUGIN_SYSTEM_PATH="$PWD/src/native/aec/deps/lib/gstreamer-1.0"
exec npm run dev
