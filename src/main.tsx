import React from "react";
import { hydrateRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

// index.html ships the opening mark as static markup so the very first paint
// already shows the same image, title and status React renders while booting.
// Hydrating (never clearing and re-rendering) adopts that shell in place: no
// blank frame between the HTML paint and React, no second live-region
// announcement and no redraw.
hydrateRoot(
  document.getElementById("root") as HTMLElement,
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
