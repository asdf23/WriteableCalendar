const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

module.exports = function withLandscape(config) {
  return withAndroidManifest(config, (config) => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(config.modResults);
    activity.$['android:screenOrientation'] = 'sensorLandscape';

    // Android 16 otherwise ignores the orientation lock on large screens.
    const name = 'android.window.PROPERTY_COMPAT_ALLOW_RESTRICTED_RESIZABILITY';
    activity.property ??= [];
    if (!activity.property.some((property) => property.$['android:name'] === name)) {
      activity.property.push({ $: { 'android:name': name, 'android:value': 'true' } });
    }
    return config;
  });
};
