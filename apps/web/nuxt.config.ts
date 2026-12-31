import tailwindcss from '@tailwindcss/vite'

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  ssr: false,
  devtools: { enabled: true },

  modules: ['shadcn-nuxt', '@nuxt/eslint'],

  css: ['~/assets/css/tailwind.css'],

  vite: {
    plugins: [tailwindcss()],
  },

  shadcn: {
    prefix: '',
    componentDir: './app/components/ui',
  },

  components: [
    { path: '~/components/common', pathPrefix: false },
    { path: '~/components/layout', pathPrefix: false },
    { path: '~/components/features', pathPrefix: false },
  ],

  runtimeConfig: {
    public: {
      apiBaseUrl: process.env.NUXT_PUBLIC_API_BASE_URL || 'http://localhost:3333',
    },
  },

  app: {
    head: {
      // 挂在 <body> 而不是应用根节点，传送到 body 的弹窗与菜单才能继承同一套样式；
      // 也不能挂在 <html>，否则 .ds-root 的 14px 字号会改变 rem 基准
      htmlAttrs: { lang: 'zh-CN', class: 'ds' },
      bodyAttrs: { class: 'ds-root' },
      title: 'TokTaken — Centralized Token Telemetry Platform',
      meta: [
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        {
          name: 'description',
          content:
            'Centralized real-time LLM token telemetry and time-series analytics platform for agent harnesses.',
        },
      ],
      link: [
        { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;500&display=swap',
        },
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=Material+Symbols+Rounded:opsz,wght,FILL,GRAD@20..48,400,0..1,0&display=block',
        },
      ],
      script: [
        {
          async: true,
          src: 'https://www.googletagmanager.com/gtag/js?id=G-VJZTX86ZFW',
        },
        {
          innerHTML: [
            'window.dataLayer = window.dataLayer || [];',
            'function gtag(){dataLayer.push(arguments);}',
            "gtag('js', new Date());",
            "gtag('config', 'G-VJZTX86ZFW');",
          ].join('\n'),
        },
      ],
    },
  },
})
