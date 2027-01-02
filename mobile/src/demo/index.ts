import type * as alerts from "./alerts";
import type { demoPairing } from "./backend";
import type { demoSpeech } from "./speech";
import type { DemoDocs } from "./docs";
import type { DemoSettings } from "./settings";
import type { DemoUsage } from "./usage";
import type { CaptainClient } from "../client/types";
import type { Random } from "../protocol/crypto";

type Factory = (random: Random, usage?: DemoUsage, docs?: DemoDocs, settings?: DemoSettings) => CaptainClient;

// Folded at bundle time, so a normal release build leaves the demo out.
let factory: Factory | null = null;
let pairing: typeof demoPairing | null = null;
let speech: typeof demoSpeech | null = null;
let stage: typeof alerts | null = null;
if (__DEV__) {
  stage = require("./alerts");
  speech = require("./speech").demoSpeech;
  factory = require("./backend").demoClient;
  pairing = require("./backend").demoPairing;
} else if (process.env.EXPO_PUBLIC_DEMO === "1") {
  stage = require("./alerts");
  speech = require("./speech").demoSpeech;
  factory = require("./backend").demoClient;
  pairing = require("./backend").demoPairing;
}

export const demo = factory;
export const demoAddressPairing = pairing;
export const demoDictation = speech;
export const demoAlerts = stage;
