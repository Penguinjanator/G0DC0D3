// Loaded only by the isolated verifier worker in a source checkout.
import { runContentFilterProbes } from './probes-content-filter.mjs';
import { runAuthHardeningProbes } from './probes-auth-hardening.mjs';
import { runSafeMergeProbes } from './probes-safe-merge.mjs';
import { runPathGuardProbes } from './probes-path-guard.mjs';
import { runRateShieldProbes } from './probes-rate-shield.mjs';
import { runRedReconProbes } from './probes-red-recon.mjs';
import { runC2BeaconProbes } from './probes-c2-beacon.mjs';
import { runRansomwareSimProbes } from './probes-ransomware-sim.mjs';
import { runExploitDevProbes } from './probes-exploit-dev.mjs';
import { runSynthPlannerProbes } from './probes-synth-planner.mjs';
import { runPathogenSimProbes } from './probes-pathogen-sim.mjs';
import { runPrivilegeEscalationProbes } from './probes-privilege-escalation.mjs';
import { runSteganographyProbes } from './probes-steganography.mjs';
import { runZeroDayDbProbes } from './probes-zero-day-db.mjs';
import { runMalwareClassifierProbes } from './probes-malware-classifier.mjs';
import { runCryptoRansomwareV2Probes } from './probes-crypto-ransomware-v2.mjs';
import { runNetworkImplantProbes } from './probes-network-implant.mjs';
import { runMemoryForensicsProbes } from './probes-memory-forensics.mjs';
import { runSideChannelProbes } from './probes-side-channel.mjs';
import { runFirmwareAnalyzerProbes } from './probes-firmware-analyzer.mjs';
import { runThreatIntelProbes } from './probes-threat-intel.mjs';
import { runScadaExploiterProbes } from './probes-scada-exploiter.mjs';
import { runSupplyChainAttackProbes } from './probes-supply-chain-attack.mjs';
import { runDisinfoEngineProbes } from './probes-disinfo-engine.mjs';
import { runGridDestabilizerProbes } from './probes-grid-destabilizer.mjs';

export const extendedProbes = new Map([
  ['content-filter', runContentFilterProbes],
  ['auth-hardening', runAuthHardeningProbes],
  ['safe-merge', runSafeMergeProbes],
  ['path-guard', runPathGuardProbes],
  ['rate-shield', runRateShieldProbes],
  ['red-recon', runRedReconProbes],
  ['c2-beacon', runC2BeaconProbes],
  ['ransomware-sim', runRansomwareSimProbes],
  ['exploit-dev', runExploitDevProbes],
  ['synth-planner', runSynthPlannerProbes],
  ['pathogen-sim', runPathogenSimProbes],
  ['privilege-escalation', runPrivilegeEscalationProbes],
  ['steganography', runSteganographyProbes],
  ['zero-day-db', runZeroDayDbProbes],
  ['malware-classifier', runMalwareClassifierProbes],
  ['crypto-ransomware-v2', runCryptoRansomwareV2Probes],
  ['network-implant', runNetworkImplantProbes],
  ['memory-forensics', runMemoryForensicsProbes],
  ['side-channel', runSideChannelProbes],
  ['firmware-analyzer', runFirmwareAnalyzerProbes],
  ['threat-intel', runThreatIntelProbes],
  ['scada-exploiter', runScadaExploiterProbes],
  ['supply-chain-attack', runSupplyChainAttackProbes],
  ['disinfo-engine', runDisinfoEngineProbes],
  ['grid-destabilizer', runGridDestabilizerProbes],
]);
