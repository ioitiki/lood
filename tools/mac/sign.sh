#!/bin/bash
# sign.sh : run this in Terminal on the Mac. Signs the lood.app beside it with your Developer ID. If a notary profile
# called "lood" is stored in your keychain, it also sends the app to Apple to be checked, and packs lood.zip to share.
#   Once, to store that profile (it asks for your Apple ID and an app-specific password, and keeps them in your keychain):
#   xcrun notarytool store-credentials lood --team-id TEAM
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); A=$HERE/lood.app; Z=$HERE/lood.zip
[ -d "$A" ] || { echo "There is no $A yet."; exit 1; }
ID=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)
[ -n "$ID" ] || { echo "No Developer ID Application certificate in the keychain."; exit 1; }
TEAM=${ID##*\(}; TEAM=${TEAM%\)}
echo "Signing as: $ID"
# A copy is signed and then takes the app's place, so that the app is as it was when a step fails.
T=$(mktemp -d "$HERE/signing.XXXXXX"); N=$T/lood.app
trap 'if [ -e "$A" ] || mv "$T/old.app" "$A"; then rm -rf "$T"; fi' EXIT
cp -Rp "$A" "$N"
# The inner programs first: the signature of the app covers them. No entitlements: none makes code while it runs.
codesign --force --options runtime --timestamp --identifier local.lood.browser.page --sign "$ID" "$N/Contents/MacOS/lood-page"
# An app built before there was a lood-net has none.
if [ -e "$N/Contents/MacOS/lood-net" ]; then
  codesign --force --options runtime --timestamp --identifier local.lood.browser.net --sign "$ID" "$N/Contents/MacOS/lood-net"
fi
codesign --force --options runtime --timestamp --sign "$ID" "$N"
codesign --verify --strict --deep --verbose=1 "$N"
mv "$A" "$T/old.app"; mv "$N" "$A"; rm -rf "$T"
if ! xcrun notarytool history --keychain-profile lood >/dev/null 2>&1; then
  echo; echo "Signed. It is not notarized, so other Macs will still warn about it. To do that too, run this once and then this script again:"
  echo "  xcrun notarytool store-credentials lood --team-id $TEAM"; exit 0
fi
rm -f "$Z"; ditto -c -k --keepParent "$A" "$Z"
echo "Sending it to Apple, which mostly takes a few minutes..."
xcrun notarytool submit "$Z" --keychain-profile lood --wait | tee /tmp/lood-notary.$$; r=$(grep -c "status: Accepted" /tmp/lood-notary.$$ || true); rm -f /tmp/lood-notary.$$
[ "$r" != 0 ] || { echo "Apple did not accept it. xcrun notarytool log ID --keychain-profile lood says why."; exit 1; }
xcrun stapler staple "$A"; rm -f "$Z"; ditto -c -k --keepParent "$A" "$Z"
spctl --assess --type execute --verbose "$A"; echo "Ready to share: $Z"
