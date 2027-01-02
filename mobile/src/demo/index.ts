import type { demoPairing } from "./backend";
import type { CaptainClient } from "../client/types";
import type { Random } from "../protocol/crypto";

type Factory = (random: Random) => CaptainClient;

// Folded at bundle time, so a normal release build leaves the demo out.
let factory: Factory | null = null;
let pairing: typeof demoPairing | null = null;
if (__DEV__) {
  factory = require("./backend").demoClient;
  pairing = require("./backend").demoPairing;
} else if (process.env.EXPO_PUBLIC_DEMO === "1") {
  factory = require("./backend").demoClient;
  pairing = require("./backend").demoPairing;
}

export const demo = factory;
export const demoAddressPairing = pairing;
