/**
 * Pages for the `config.pages` tests. Invented for these tests: the business,
 * its products and its prices are made up, and the markup is the kind a
 * component framework with utility classes produces.
 */

export const SERVICE_PAGE_URL = 'https://store.example.com/services/bike-fitting'

/** A service page: one offer in its structured data, a table, a list, an FAQ. */
export const SERVICE_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Bike fitting | Ridgeline Cycles</title>
  <meta name="description" content="A two-hour fitting on your own bike, with a written report.">
  <meta property="og:title" content="Bike fitting at Ridgeline Cycles">
  <link rel="canonical" href="https://store.example.com/services/bike-fitting">
  <style>.hero { color: red }</style>
  <script>window.dataLayer = [{ secret: 'tracking-id-123' }]</script>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Service",
    "name": "Bike fitting",
    "brand": { "@type": "Brand", "name": "Ridgeline Cycles" },
    "offers": {
      "@type": "Offer",
      "price": "180.00",
      "priceCurrency": "USD",
      "availability": "https://schema.org/InStock"
    },
    "aggregateRating": { "@type": "AggregateRating", "ratingValue": "4.8", "bestRating": "5", "reviewCount": 212 }
  }
  </script>
</head>
<body>
  <header><a href="/">Ridgeline Cycles</a><nav><a href="/shop">Shop</a><a href="/services">Services</a></nav></header>
  <main>
    <div class="flex flex-col gap-4">
      <h1><span class="block">Bike fitting</span><span class="block">for riders of every level</span></h1>
      <p>We measure you, adjust your bike, and send you home with a <strong>written report</strong>.</p>
      <div class="flex gap-2">
        <a class="inline-flex" href="/book?service=fitting">Book a fitting</a>
        <a class="inline-flex" href="https://store.example.com/services">All services</a>
      </div>
    </div>
    <section>
      <h2>What is included</h2>
      <ul>
        <li>Saddle height and setback</li>
        <li>Cleat position</li>
        <li>A follow-up visit <em>within 30 days</em></li>
      </ul>
    </section>
    <section>
      <h2>Prices</h2>
      <table>
        <thead><tr><th>Fitting</th><th>Time</th><th>Price</th></tr></thead>
        <tbody>
          <tr><td>Standard</td><td>2 hours</td><td>$180</td></tr>
          <tr><td>Race | Triathlon</td><td>3 hours</td><td>$260</td></tr>
        </tbody>
      </table>
    </section>
    <section>
      <h2>Questions</h2>
      <h3>Do I bring my own bike?</h3>
      <p>Yes. Bring the bike, your shoes and the shorts you ride in.</p>
      <h3>Can I get a refund?</h3>
      <p>Cancel up to 24 hours before your appointment for a full refund.</p>
      <div hidden><p>This sentence is hidden from visitors.</p></div>
      <div class="hidden md:block"><p>Shown on wider screens only.</p></div>
    </section>
    <svg><text>decorative drawing</text></svg>
    <button aria-expanded="false">Open the size chart</button>
  </main>
  <aside><p>Sign up for our newsletter.</p></aside>
  <footer><p>Copyright Ridgeline Cycles. All rights reserved.</p></footer>
  <script>console.log('hydrate')</script>
</body>
</html>`

/** An article: dates and an author in its structured data, no offer. */
export const ARTICLE_PAGE_HTML = `<!doctype html>
<html>
<head>
  <title>How to choose a saddle</title>
  <meta name="description" content="Width first, then shape, then padding.">
  <script type="application/ld+json">
  {"@context":"https://schema.org","@graph":[
    {"@type":"BlogPosting","headline":"How to choose a saddle",
     "author":{"@type":"Person","name":"Mara Lindqvist"},
     "datePublished":"2026-03-04","dateModified":"2026-05-19"},
    {"@type":"BreadcrumbList","itemListElement":[]}
  ]}
  </script>
</head>
<body>
  <main>
    <article>
      <h1>How to choose a saddle</h1>
      <p>Most riders pick a saddle by how soft it feels in the shop. Width matters far more than padding.</p>
      <h2>Measure your sit bones</h2>
      <p>Sit on a piece of corrugated cardboard, stand up, and measure between the two dents.</p>
      <blockquote><p>Add twenty millimetres to that number.</p></blockquote>
      <pre><code>width = sit bones + 20 mm</code></pre>
    </article>
  </main>
</body>
</html>`

/** A category page: several priced things, so no single price is the page's. */
export const CATEGORY_PAGE_HTML = `<!doctype html>
<html>
<head>
  <title>Helmets</title>
  <script type="application/ld+json">{"@type":"Product","name":"Road helmet","offers":{"@type":"Offer","price":"120","priceCurrency":"USD"}}</script>
  <script type="application/ld+json">{"@type":"Product","name":"Trail helmet","offers":{"@type":"Offer","price":"95","priceCurrency":"USD"}}</script>
</head>
<body>
  <main>
    <h1>Helmets</h1>
    <p>Every helmet we sell is tested to the current road and trail standards.</p>
    <a class="block" href="/helmets/road"><h3>Road helmet</h3><p>Light and well ventilated.</p></a>
    <a class="block" href="/helmets/trail"><h3>Trail helmet</h3><p>Extra coverage at the back.</p></a>
  </main>
</body>
</html>`

/** A page the browser fills in after it loads: nothing to copy. */
export const APP_SHELL_HTML = `<!doctype html>
<html><head><title>Design studio</title></head>
<body><main><div id="root"></div></main><script src="/app.js"></script></body></html>`

/** A page with no <main>: the whole body is read, minus its chrome. */
export const NO_MAIN_HTML = `<!doctype html>
<html><head><title>Opening hours</title><meta name="robots" content="noindex, follow"></head>
<body>
  <header><p>Ridgeline Cycles header</p></header>
  <div><h1>Opening hours</h1><p>We are open Tuesday to Saturday, from nine in the morning until six in the evening.</p></div>
  <footer><p>Footer links</p></footer>
</body></html>`
