import { defineConfig } from "astro/config";
import react from "@astrojs/react";

// astro build 会把预打包缓存写成 production 版 React（jsxDEV = undefined），
// 若与正在运行的 dev 共用 node_modules/.vite，dev 的 React island 会全部水合失败、图表空白。
// 构建单独用一个缓存目录，互不覆盖。
const isBuild = process.argv.includes("build");

// 静态输出：构建时直读 Postgres 渲染；/api/*.json 端点同时产出静态 JSON 供程序化访问。
// 上线 Cloudflare Pages 无需适配器；接入实时行情（价差监控）后再切换 hybrid + cloudflare。
export default defineConfig({
  site: "https://macroinvest.soulcreator.cn",
  output: "static",
  integrations: [react()],
  // 中文在根路径（/），英文在 /en/ 前缀下，两套页面共用 views/ 模板。
  // 外部站点（soulcreator.cn/zh/...）与浏览器补全会带上 /zh，
  // 这里把 /zh 及其子页跳到对应根路径，避免直接 404。
  redirects: {
    "/zh": "/",
    "/zh/engines": "/engines",
    "/zh/backtest": "/backtest",
    "/backtest/mg7": "/backtest",
    "/backtest/etf": "/backtest",
    "/zh/backtest/mg7": "/backtest",
    "/zh/backtest/etf": "/backtest",
    "/zh/trades": "/trades",
    "/zh/strategies": "/strategies",
    "/zh/gurus": "/gurus",
  },
  vite: {
    cacheDir: isBuild ? "node_modules/.vite-build" : "node_modules/.vite",
    // ECharts 体积大，dev 冷启动显式预打包，避免首次请求 30s 级编译
    optimizeDeps: { include: ["echarts"] },
  },
});
