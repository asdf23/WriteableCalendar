# Privacy and data locations

The applications use the calendar and server you configure. There is no bundled
public account, server password, cloud subscription or personal calendar fixture.

| Data | Location |
| --- | --- |
| Tablet handwriting and deletion IDs | Local native storage, exported ICS files, and your configured CalDAV month journals after sync |
| Tablet server credentials | Android secure storage through Expo SecureStore |
| Conventional events and published source links | Your CalDAV VEVENT resources |
| StrokeBridge kept drafts, hashes and recovery records | Backend metadata directory; use a durable private volume when hosted |
| Unkept selections/group edits | Browser memory until reload |
| Local demo reset backups | Ignored `.data/demo-event-backups/` directory |

StrokeBridge does not persist source ICS, handwriting samples or a separate ink
mirror. It reads and caches source geometry in memory to render and analyze it.
Production login reuses the configured CalDAV username/password values over HTTPS;
backend environment/configuration files therefore contain sensitive information.

Never commit user ICS files, `.env` files, metadata, server exports, keys or private
deployment YAML. Only `strokebridge/data/sample.ics` is an intentional checked-in
calendar, generated from simple geometric samples. Demo videos should contain
only material you are comfortable making public.
