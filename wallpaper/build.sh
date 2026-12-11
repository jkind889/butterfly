#!/bin/sh
# Builds wallpaper/build/Imago.app: the site (vite build) wrapped in a small native app that shows it as the desktop
# wallpaper. Needs the Xcode command line tools (swiftc). `--install` also copies it to /Applications.
set -eu
cd "$(dirname "$0")/.."

APP="wallpaper/build/Imago.app"
ARCH="$(uname -m)"

npm run build

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp wallpaper/Info.plist "$APP/Contents/Info.plist"
cp -R dist "$APP/Contents/Resources/site"
[ -f wallpaper/AppIcon.icns ] && cp wallpaper/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"

swiftc -O -swift-version 5 -target "$ARCH-apple-macos13.0" \
  -framework AppKit -framework WebKit -framework ServiceManagement -framework IOKit \
  wallpaper/Sources/*.swift -o "$APP/Contents/MacOS/Imago"

codesign --force --sign - "$APP"
echo "built $APP"

if [ "${1:-}" = "--install" ]; then
  DEST="/Applications/Imago.app"
  pkill -x Imago 2>/dev/null || true
  rm -rf "$DEST"
  cp -R "$APP" "$DEST"
  echo "installed $DEST"
fi
