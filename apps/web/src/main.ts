import { createApp } from "vue";
import App from "./App.vue";
import { vFocusTrap } from "./lib/focus-trap";
import { initPwa, registerServiceWorker } from "./lib/pwa";
import "./styles/main.css";

initPwa();
registerServiceWorker();
createApp(App).directive("focus-trap", vFocusTrap).mount("#app");
