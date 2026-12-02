import tailwindcss from "@tailwindcss/vite";

// Inline init script that sets `data-theme` on <html> before hydration so
// dark/light tokens render correctly on first paint (no flicker). Logic must
// stay in sync with `composables/useThemePreference.ts` and the
// `<ThemeSwitcher>` component.
const THEME_INIT_SCRIPT = `(function(){try{var k="forms-org-theme";var s=localStorage.getItem(k);var d=document.documentElement;if(s==="light"||s==="dark"){d.setAttribute("data-theme",s);return;}d.setAttribute("data-theme",window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");}catch(e){}})();`;

export default defineNuxtConfig({
  compatibilityDate: "2025-01-01",
  devtools: { enabled: true },

  devServer: {
    // Port 3001 keeps the dev server free of conflicts with `debipro/forms`,
    // which uses 3000 with a Salesforce OAuth callback registered for that
    // port. This template doesn't perform an OAuth callback, so any port is
    // fine in production; the value here is dev-only.
    port: 3001,
  },

  // The 5 environment variables the customer pastes in Vercel. Names are
  // intentionally framework-agnostic (no `NUXT_PUBLIC_*` prefix) so that
  // customers don't see Nuxt-specific naming. We wire them by hand here.
  runtimeConfig: {
    sfInstanceUrl: process.env.SF_INSTANCE_URL,
    sfRefreshToken: process.env.SF_REFRESH_TOKEN,
    sfLoginUrl: process.env.SF_LOGIN_URL,
    debiSecretKey: process.env.DEBI_SECRET_KEY,
    // Optional: Salesforce Connector key for abandoned-cart mode (fs_live_* or fs_test_*)
    sfConnectorKey: process.env.SF_CONNECTOR_KEY,
    // Optional: which preset of `server/org.config.ts` to use ("default" if empty)
    sfOrgPreset: process.env.SF_ORG_PRESET,
    public: {
      debiPublicKey: process.env.DEBI_PUBLIC_KEY,
      // Public on purpose: donors see these in the form copy.
      // Set them in Vercel and redeploy to change them.
      orgContactEmail: process.env.ORG_CONTACT_EMAIL || "",
      orgName: process.env.ORG_NAME || "",
    },
  },

  // Disable Nuxt's default directory-prefixing so components in nested
  // folders keep their natural names. Without this, `components/fields/
  // FieldText.vue` auto-imports as `<FieldsFieldText>` and
  // `components/flow/StepsIndicator.vue` as `<FlowStepsIndicator>`, which
  // breaks silently (unknown tags render as empty DOM elements with no
  // error). One entry is enough — it recurses into all subfolders.
  components: [{ path: "~/components", pathPrefix: false }],

  css: ["~/assets/css/main.css"],

  // Allow every page (and the API endpoints behind it) to be embedded in
  // a third-party site as an `<iframe>`. Vercel doesn't set a default
  // `X-Frame-Options`; what would otherwise block embedding is the CSP
  // `frame-ancestors` directive, which here is set to `*` (any origin).
  //
  // If you want to restrict embedding to a specific list of sites,
  // replace the `*` with a space-separated list of origins, e.g.
  // `"frame-ancestors https://techo.org https://www.techo.org"`. Do not
  // re-introduce `X-Frame-Options` — modern browsers ignore it when
  // CSP `frame-ancestors` is present, and the two can conflict in
  // confusing ways.
  routeRules: {
    "/**": {
      headers: {
        "Content-Security-Policy": "frame-ancestors *",
      },
    },
  },

  vite: {
    plugins: [tailwindcss()],
  },

  app: {
    head: {
      htmlAttrs: { lang: "es-AR" },
      title: "Flujo Salesforce",
      meta: [
        {
          name: "description",
          content:
            "Autoservicio para donantes: actualizar método de pago y monto de la donación",
        },
      ],
      link: [
        {
          rel: "preconnect",
          href: "https://fonts.googleapis.com",
        },
        {
          rel: "preconnect",
          href: "https://fonts.gstatic.com",
          crossorigin: "",
        },
        {
          rel: "stylesheet",
          href: "https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700&display=swap",
        },
      ],
      script: [
        // Theme-init must run before hydration to avoid a flash of wrong theme
        // on first paint. Placed in <head> so it executes synchronously before
        // <body> is rendered.
        {
          key: "theme-init",
          tagPosition: "head",
          innerHTML: THEME_INIT_SCRIPT,
        },
        // Debi tokenization SDK — exposes `window.Debi` for client-side use.
        {
          src: "https://js.debi.pro/v1/",
          defer: true,
        },
      ],
    },
  },
});
