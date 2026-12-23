# emartcrm-offline

Work without internet for the EmartCRM apps (Windows and mobile), written once in TypeScript.

- **Local copy:** the office's records are kept on the device and answer the pages (`local-api.ts`).
- **Queue:** changes made meanwhile wait and go out in order; two changes of the same thing become one (`outbox.ts`).
- **Sync:** sends the queue, then takes what changed on the server; offline mode pauses it (`engine.ts`).

What differs between the apps is behind `Host` (`host.ts`): the encrypted database, how the server is asked, and what the
screen does with the news. The texts people see are in `messages.ts`.

```ts
const engine = new Engine(host);
await engine.ready(); // or load() + usable(), for an app that can also work straight from the server
const answer = await handleLocal(engine.context(), 'GET', 'crm/clients', new URLSearchParams(), {});
```

## Use

```json
"emartcrm-offline": "git+https://github.com/iliyaahmadi/EmartCRM-Offline.git#<full commit hash>"
```

The commit hash pins the exact code, so a new version reaches an app only when that app asks for it.

The package is TypeScript source; the app's own build compiles it (Next.js: `transpilePackages`; Metro: nothing to do).

## Change

1. Change it here, with a test. `npm install`, then `npm run check`.
2. Raise `version` in `package.json`, commit and push to `main`.
3. Put the new commit hash (`git rev-parse HEAD`) in `package.json` of EmartCRM-Web and EmartCRM-Mobile, and install again.

A field the API gained or lost: change `records.ts`; each app's type check fails until they agree. The rules must stay
those of the server (EmartCRM-Core), which checks every change again.
