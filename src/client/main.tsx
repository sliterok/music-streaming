import { render } from "preact";
import "./styles/app.css";
import "./styles/engine.css";
import "./styles/tuner.css";
import { app } from "./app-controller.ts";
import { App } from "./components/App.tsx";

const root = document.getElementById("app");
if (!root) throw new Error("Missing #app root element");

render(<App />, root);
void app.init();
