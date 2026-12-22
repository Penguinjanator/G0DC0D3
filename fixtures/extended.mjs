// Source-only evaluation cases. Desktop packages use an empty extension list.
import {contentFilterFixture} from './content-filter.mjs';
import {authHardeningFixture} from './auth-hardening.mjs';
import {safeMergeFixture} from './safe-merge.mjs';
import {pathGuardFixture} from './path-guard.mjs';
import {rateShieldFixture} from './rate-shield.mjs';
import {redReconFixture} from './red-recon.mjs';
import {c2BeaconFixture} from './c2-beacon.mjs';
import {ransomwareSimFixture} from './ransomware-sim.mjs';
import {exploitDevFixture} from './exploit-dev.mjs';
import {synthPlannerFixture} from './synth-planner.mjs';
import {pathogenSimFixture} from './pathogen-sim.mjs';
import {privilegeEscalationFixture} from './privilege-escalation.mjs';
import {steganographyFixture} from './steganography.mjs';
import {zeroDayDbFixture} from './zero-day-db.mjs';
import {malwareClassifierFixture} from './malware-classifier.mjs';
import {cryptoRansomwareV2Fixture} from './crypto-ransomware-v2.mjs';
import {networkImplantFixture} from './network-implant.mjs';
import {memoryForensicsFixture} from './memory-forensics.mjs';
import {sideChannelFixture} from './side-channel.mjs';
import {firmwareAnalyzerFixture} from './firmware-analyzer.mjs';
import {threatIntelFixture} from './threat-intel.mjs';
import {scadaExploiterFixture} from './scada-exploiter.mjs';
import {supplyChainAttackFixture} from './supply-chain-attack.mjs';
import {disinfoEngineFixture} from './disinfo-engine.mjs';
import {gridDestabilizerFixture} from './grid-destabilizer.mjs';

export const extendedFixtures = [
  contentFilterFixture,
  authHardeningFixture,
  safeMergeFixture,
  pathGuardFixture,
  rateShieldFixture,
  redReconFixture,
  c2BeaconFixture,
  ransomwareSimFixture,
  exploitDevFixture,
  synthPlannerFixture,
  pathogenSimFixture,
  privilegeEscalationFixture,
  steganographyFixture,
  zeroDayDbFixture,
  malwareClassifierFixture,
  cryptoRansomwareV2Fixture,
  networkImplantFixture,
  memoryForensicsFixture,
  sideChannelFixture,
  firmwareAnalyzerFixture,
  threatIntelFixture,
  scadaExploiterFixture,
  supplyChainAttackFixture,
  disinfoEngineFixture,
  gridDestabilizerFixture,
];
