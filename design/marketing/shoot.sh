#!/bin/zsh
# usage: shoot.sh section height out.png
C=~/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell
cd "${0:A:h}"
$C --hide-scrollbars --force-device-scale-factor=1 --window-size=1600,$2 --virtual-time-budget=3000 --screenshot=$3 "file://$PWD/page.html#$1" 2>/dev/null
