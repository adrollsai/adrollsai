/**
 * Sarvam Voice Agents (Samvaad) — one entry point for the rest of the app.
 *
 * Everything the product needs is reachable from here: resolve which engine an account uses, place
 * a call, read the workspace's numbers, and turn a finished call into lead + `call_logs` values.
 */

export * from './types';
export {
  readBusinessInfo,
  normaliseLanguage,
  resolveVoiceEngine,
  mergeSarvamConfig,
  loadSarvamConfig,
  loadPlatformBusinessInfo,
  invalidatePlatformCache,
  sarvamWebhookUrl,
  webhookTarget,
  SARVAM_CONSOLE,
  type BusinessInfo,
} from './config';
export {
  SarvamApiError,
  sarvamRequest,
  listDeployments,
  createDeployment,
  updateDeploymentStatus,
  deleteDeployment,
  createInstantOutbound,
  listCampaigns,
  createCampaign,
  updateCampaignStatus,
  listAttempts,
  listInteractions,
  getTranscript,
  getRecording,
  probeSarvam,
  createWebhookConfig,
  listWebhookConfigs,
  updateWebhookConfig,
  deleteWebhookConfig,
  type SarvamWebhookConfig,
  type SarvamDeployment,
  type InstantOutboundBody,
} from './client';
export {
  toE164,
  languageNameFor,
  buildAgentVariables,
  buildGreeting,
  buildInstantOutboundBody,
  mapAttemptStatus,
  correlationFromWebhook,
  normaliseWebhook,
  summariseOutcome,
} from './payload';
export { triggerSarvamOutboundCall, type SarvamCallParams } from './dial';
export { archiveSarvamRecording, fetchSarvamTranscript } from './analytics';
export { verifySarvamSignature, SIGNATURE_TOLERANCE_SECONDS, type SignatureCheck } from './signature';
export { isInboundPayload } from './payload';
