# Let customers ask your site a question

This Cloudflare Worker reads your existing public HTML. A chat assistant that opens the site can find your prices, policies and links to book or ask for a quote. A visitor using a browser sees your usual site. Connect a Rebilder site key to answer questions at `/ask`.

Use a hostname that already points to your website through a [proxied Cloudflare DNS record](https://developers.cloudflare.com/workers/configuration/routing/routes/). The Worker runs on a route in front of your existing site. Check that the route is free. If another Worker already serves your site, [add the gateway to that Worker](https://rebilder.com/docs/adapters/cloudflare) instead of replacing it. Choose one final HTTPS hostname, including `www` if your site redirects there.

## Use the dashboard

1. Download the [Worker kit](https://rebilder.com/downloads) and open `worker.js` from the ZIP. This file contains the complete module. It needs no install or build.
2. In Cloudflare Workers, create a new Worker. Replace the starter module with the contents of `worker.js`. Deploy it without a public preview address.
3. In the Worker settings, add the text variable `REBILDER_DOMAIN` with your exact hostname, for example `www.example.com`. If `/ask` already belongs to your website, also set `REBILDER_ASK_PATH` to `/ask-this-site`. Check that the selected address is free.
4. Add a [Worker route](https://developers.cloudflare.com/workers/configuration/routing/routes/) such as `www.example.com/*`. Keep your existing origin and DNS record. At this point an assistant can read a copy of your public pages.
5. For live questions, add the site’s own key from [Rebilder Console](https://rebilder.com/console/install) as a [Worker secret](https://developers.cloudflare.com/workers/configuration/secrets/) named `REBILDER_API_KEY`. Deploy the changes. Keep the key out of text variables, files and chat.

## Or use the command line

Use Node.js 24 or later. In the extracted directory, run these commands with your own hostname. The source in `src/index.ts` and the ready-to-use module implement the same flow.

```sh
npm install
npm run setup -- www.example.com
npm run preview
```

If `/ask` is taken, add `--keep-ask` to the setup command. Review the generated `rebilder-site.json`. The preview is a local build. Check the route and the hostname before the next steps. You need permission to change the Cloudflare zone.

```sh
npx wrangler login
npm run publish:site
npm run connect
npm run check:site
```

Enter the key only at Wrangler’s secret prompt. Use a fresh directory for each site. The setup command won't overwrite a previous config.

## Check the result

- Open the homepage in a browser and check that the original page loads.
- In a new chat with web access, ask “Using https://www.example.com/ what does the business offer? Include the source and the next link.” Replace the example address with yours. A chat may answer from a cached copy or skip the web.
- Open `https://www.example.com/ask?q=What+do+you+offer%3F` using your own domain and chosen path. Look for an answer with a source. Edit the question and try another one. The form works without JavaScript. Questions appear in the address, so keep private details out.
- Add `&format=md` to compare the text a chat can read. The first question may start indexing. Check the pages in Console if no source is available yet. The command `npm run check:site` checks the public homepage and the same question as data, text and a browser page. It never submits a booking or a contact form.

## What the Worker sends

An ordinary page read uses the public page without the visitor’s session. The Worker leaves account, checkout, admin and signed addresses with the origin. The site must serve useful HTML for a copy. A price that exists only inside a signed-in session stays there.

Adding the secret connects the chosen question path to Rebilder for this site and makes the question link visible in assistant copies. Public questions go to the Rebilder answer service. Use public details only. The Worker also offers a guide at `/llms.txt` and preserves an existing text guide. No chat plugin is required.

Visit reporting is off by default. To enable assistant visit reporting, set `REBILDER_REPORT_VISITS` to `true` and `REBILDER_STORE_ID` to the site ID from Console. With the CLI, add `--report-visits YOUR-SITE-ID` to setup. This sends assistant and crawler events to Rebilder. The site ID is different from the secret.

## Turn it off

Remove the Worker route in Cloudflare to return traffic directly to the origin. Removing just the secret turns off the question service and visit reporting. The Worker makes no edits to your website or catalog.

The Worker and gateway use the Apache License 2.0. The ZIP includes the license and source for the Worker. The [gateway source](https://github.com/rebilder/rebilder) is public.
