import { sidebar } from "vuepress-theme-hope";

export const sidebarConfig = sidebar({
  "/": false,
  "/posts/随笔/": "structure",
  "/posts/博客/": "structure",
  "/notes/": "structure",
});

export default sidebarConfig;
