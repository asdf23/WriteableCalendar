const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

const calendarTypes = ['text/calendar', 'application/ics', 'application/icalendar', 'text/x-vcalendar'];

module.exports = function withCalendarIntents(config) {
  return withAndroidManifest(config, (config) => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(config.modResults);
    const filters = activity['intent-filter'] ??= [];
    for (const action of ['VIEW', 'SEND']) {
      const name = `android.intent.action.${action}`;
      if (filters.some((filter) => filter.action?.some((item) => item.$['android:name'] === name)
        && filter.data?.some((item) => item.$['android:mimeType'] === 'text/calendar'))) continue;
      const types = action === 'SEND' ? [...calendarTypes, 'text/plain', 'application/octet-stream'] : calendarTypes;
      filters.push({
        action: [{ $: { 'android:name': name } }],
        category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
        data: types.map((type) => ({ $: { 'android:mimeType': type } })),
      });
    }
    return config;
  });
};
