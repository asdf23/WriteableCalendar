# Third-party software

The root GPL version 3 license applies to this project's source. Dependencies and
vendor SDKs retain their own terms. Package lockfiles record JavaScript dependency
versions; Gradle declarations record native dependencies. Installed dependency
trees and precompiled vendor SDK binaries are not checked into this repository.

- Expo, React and React Native provide the application framework. Expo is MIT licensed.
- `ical.js` is MPL-2.0 licensed. The included line-folding patch changes that library;
  retain its upstream notices and license when distributing the patched library.
- `@xmldom/xmldom` is MIT licensed and parses CalDAV responses.
- The native module resolves `com.onyx.android.sdk:onyxsdk-pen:1.5.4` from BOOX's
  Maven repository. [Onyx's SDK examples](https://github.com/onyx-intl/OnyxAndroidDemo)
  describe the integration. Vendor SDK licensing is separate from this repository's
  license; review the SDK terms before distributing binaries built with it.
- `org.lsposed.hiddenapibypass:hiddenapibypass:6.1` is also resolved by Gradle.

This source publication makes no claim of F-Droid eligibility or vendor endorsement.
The full transitive dependency license inventory should be reviewed for a binary release.
