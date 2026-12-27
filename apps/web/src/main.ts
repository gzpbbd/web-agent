import { createApp } from "vue";
import App from "./App.vue";
import { initPwa, registerServiceWorker } from "./lib/pwa";
import "./styles/main.css";

initPwa();
registerServiceWorker();
createApp(App).mount("#app");
