import { navbar } from "vuepress-theme-hope";

export const navbarConfig = navbar([
  "/",
  { text: "随笔", link: "/posts/随笔/", icon: "fa-solid fa-pen-nib" },
  { text: "博客", link: "/posts/博客/", icon: "fa-solid fa-code" },
  { text: "笔记", link: "/notes/", icon: "fa-solid fa-book" },
  { text: "关于我", link: "/me.html", icon: "fa-solid fa-user" },
]);

export default navbarConfig;
