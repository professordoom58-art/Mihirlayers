import type { CEP_Config } from "vite-cep-plugin";
import { version } from "./package.json";

const config: CEP_Config = {
  version,
  id: "com.mihirlayers.cep",
  displayName: "Mihirlayers",
  symlink: "local",
  port: 3000,
  servePort: 5000,
  startingDebugPort: 8860,
  extensionManifestVersion: 6.0,
  requiredRuntimeVersion: 9.0,
  hosts: [
    { name: "AEFT", version: "[23.0,99.9]" },
  ],

  type: "Panel",
  iconDarkNormal: "./src/assets/light-icon.png",
  iconNormal: "./src/assets/dark-icon.png",
  iconDarkNormalRollOver: "./src/assets/light-icon.png",
  iconNormalRollOver: "./src/assets/dark-icon.png",
  // CEF flags the panel needs inside After Effects:
  //   --enable-nodejs / --mixed-context : window.cep.fs/https bridging for tiles + geocoder
  //   --allow-file-access-from-files    : lets the panel read its own file:// assets
  //   --ignore-certificate-errors       : some CEF builds reject the OpenFreeMap / Esri
  //                                       TLS chain and silently drop every tile request
  //
  // `parameters` is typed by vite-cep-plugin as a closed union of the CEF flags
  // it knows about; it writes whatever it is given into the manifest verbatim,
  // so a valid-but-unlisted switch just needs a cast.
  parameters: [
    "--v=0",
    "--enable-nodejs",
    "--mixed-context",
    "--allow-file-access-from-files",
    "--ignore-certificate-errors",
  ] as CEP_Config["parameters"],
  width: 500,
  height: 550,

  panels: [
    {
      mainPath: "./main/index.html",
      name: "main",
      panelDisplayName: "Mihirlayers",
      autoVisible: true,
      width: 620,
      height: 780,
    },
  ],
  build: {
    jsxBin: "off",
    sourceMap: true,
  },
  zxp: {
    country: "US",
    province: "CA",
    org: "Company",
    password: "password",
    tsa: [
      "http://timestamp.digicert.com/", // Windows Only
      "http://timestamp.apple.com/ts01", // MacOS Only
    ],
    allowSkipTSA: false,
    sourceMap: false,
    jsxBin: "off",
  },
  installModules: [],
  copyAssets: [],
  copyZipAssets: [],
};
export default config;
