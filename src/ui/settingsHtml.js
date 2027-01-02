import { settingsStyles } from "./styles.js";
import { settingsUiHelpers } from "./uiHelpers.js";
import { settingsNtfyTargetScript } from "./ntfyTargetScript.js";
import { settingsTargetScript } from "./targetScript.js";
import { settingsProfileScript } from "./profileScript.js";
import { settingsTestPipelineScript } from "./testPipelineScript.js";
import { settingsUpdateScript } from "./updateScript.js";
import { settingsVaultSetupScript } from "./vaultSetupScript.js";
import { settingsSourceGuidesScript } from "./sourceGuidesScript.js";
import { settingsSourcesScript } from "./sourcesScript.js";
import { settingsAiControlsScript } from "./aiControlsScript.js";
import { settingsQrScript } from "./qrEncoder.js";
import { settingsMobileDevicesScript } from "./mobileDevicesScript.js";
import { settingsClientScript } from "./clientScript.js";

export const settingsHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Email Triage Settings</title>
  <style>${settingsStyles}</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-brand">
      <h1>Email Triage</h1>
      <span id="dirtyBadge" class="badge ok">Loaded</span>
    </div>
    <div class="topbar-actions">
      <button type="button" class="pill update-pill hidden" id="updatePillBtn">Update available</button>
      <button type="button" class="secondary small" id="toggleAuthDrawer">Token &amp; Session</button>
      <button type="button" class="secondary small" id="signOutBtn">Sign Out</button>
    </div>
  </header>

  <div class="section hidden" id="authDrawer">
    <h2>Authentication</h2>
    <div class="hint">Sessions use an HttpOnly cookie automatically. Paste an ADMIN_TOKEN below only if switching tokens or loading manually.</div>
    <div class="inline-row">
      <input type="password" id="adminToken" placeholder="ADMIN_TOKEN">
      <button type="button" id="showSettings">Load Settings</button>
    </div>
  </div>

  <div id="welcomeBanner" class="welcome-banner hidden">
    <h2>Workspace Created — Save Your Admin Token</h2>
    <p class="hint">You are signed in via a secure cookie. Copy and bookmark this recovery link or token once (it will not be shown again).</p>
    <label>Admin Bookmark URL:</label>
    <div class="token-display" id="welcomeAdminUrl"></div>
    <label>Admin Token:</label>
    <div class="token-display" id="welcomeAdminToken"></div>
    <div class="btn-bar">
      <button type="button" id="copyWelcomeUrl">Copy Bookmark URL</button>
      <button type="button" class="secondary" id="copyWelcomeToken">Copy Admin Token</button>
      <button type="button" class="secondary" id="dismissWelcome">Dismiss</button>
    </div>
  </div>

  <div id="settingsArea" class="hidden">
    <section id="quickStartCard" class="section quick-start">
      <h2>Quick Start</h2>
      <div class="step" id="qsStepAi">
        <div class="step-head"><span class="step-num" id="qsNumAi">★</span> AI provider setup</div>
        <div class="hint" id="qsAiStatus">Checking AI provider configuration...</div>
        <div class="btn-bar">
          <button type="button" class="secondary small hidden" id="qsAiConfigureBtn">Configure AI Provider</button>
          <button type="button" class="small hidden" id="qsUseDetectedOllamaBtn">Use Local Ollama</button>
        </div>
      </div>
      <div class="step" id="qsStep1">
        <div class="step-head"><span class="step-num" id="qsNum1">1</span> Add a push notification channel</div>
        <div class="hint" id="envPushoverNote">Pick a channel to get urgent email alerts on your phone:</div>
        <div class="channel-pills" id="quickChannelBar">
          <button type="button" class="pill" data-quick-channel="pushover">+ Pushover</button>
          <button type="button" class="pill" data-quick-channel="ntfy">+ ntfy (No account)</button>
          <button type="button" class="pill" data-quick-channel="telegram">+ Telegram</button>
          <button type="button" class="pill" data-quick-channel="discord">+ Discord</button>
          <button type="button" class="pill" data-quick-channel="slack">+ Slack</button>
          <button type="button" class="pill" data-quick-channel="bark">+ Bark (iOS)</button>
          <button type="button" class="pill" id="quickMoreChannels">More...</button>
        </div>
      </div>
      <div class="step" id="qsStep2">
        <div class="step-head"><span class="step-num" id="qsNum2">2</span> Save &amp; verify end-to-end</div>
        <div class="hint">Saves your settings and runs a sample urgent email through AI + push delivery in one click.</div>
        <div class="btn-bar">
          <button type="button" id="quickVerifyBtn">Save &amp; Run Quick Test</button>
        </div>
        <div id="quickVerifyResult"></div>
      </div>
      <div class="step" id="qsStep3">
        <div class="step-head"><span class="step-num" id="qsNum3">3</span> Connect your email</div>
        <div class="tab-bar">
          <button type="button" class="pill tab-btn active" data-guide-tab="signin">Sign In to Email</button>
          <button type="button" class="pill tab-btn" data-guide-tab="webhook">Forwarding Webhook</button>
          <button type="button" class="pill tab-btn" data-guide-tab="routing">Cloudflare Email Routing</button>
        </div>
        <div class="tab-panel" id="guideTabSignin">
          <div id="emailSourcesArea">
            <div class="hint"><span id="sourceDeliveryBadge" class="badge">Scheduled poll (every 2 min)</span> Your emails are only read — never changed or marked as read.</div>
            <div id="sourceVaultBanner" class="vault-setup-card hidden" tabindex="-1">
              <div class="vault-setup-header">
                <strong>One-time setup: Encryption key (<code>SECRET_VAULT_KEY</code>)</strong>
                <span class="badge warn">Required for email sign-in and phone pairing</span>
              </div>
              <div class="hint">Encrypts stored mailbox passwords, OAuth tokens, and phone encryption keys with AES-256-GCM. Needed once after one-click deploys or older Software Updates — keep this key safe once set.</div>
              <div id="sourceVaultAutoBox" class="vault-auto-box hidden">
                <div class="hint" id="sourceVaultAutoDesc" style="color:var(--text);">Saved Cloudflare Update credentials detected. Click below to generate and upload <code>SECRET_VAULT_KEY</code> automatically.</div>
                <div class="btn-bar">
                  <button type="button" id="sourceVaultAutoBtn">Auto-Generate &amp; Set SECRET_VAULT_KEY</button>
                </div>
              </div>
              <div id="sourceVaultGuideWrap">
                <div class="btn-bar">
                  <a id="sourceVaultDashboardLink" class="btn-link" href="https://dash.cloudflare.com/?to=/:account/workers" target="_blank" rel="noopener noreferrer">Open Cloudflare Worker Settings ↗</a>
                  <button type="button" class="secondary small" id="sourceVaultCopyNameBtn">Copy Name (SECRET_VAULT_KEY)</button>
                </div>
                <ol class="vault-steps" id="sourceVaultSteps"></ol>
                <label id="sourceVaultKeyLabel">Generated SECRET_VAULT_KEY (256-bit random):</label>
                <div class="token-display" id="sourceVaultGeneratedKey"></div>
                <div class="btn-bar">
                  <button type="button" class="secondary small" id="sourceVaultCopyKeyBtn">Copy Key</button>
                  <button type="button" class="secondary small" id="sourceVaultRegenKeyBtn">Regenerate</button>
                  <button type="button" class="small" id="sourceVaultCheckBtn">Check Again</button>
                </div>
              </div>
              <details class="sub-details hidden" id="sourceVaultCfApiDetails">
                <summary>Or auto-configure now with a Cloudflare API Token</summary>
                <div class="hint">Create a scoped token at <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">Cloudflare API Tokens</a> with <strong>Workers Scripts: Edit</strong> permission (same token used by Software Updates). Used once and never stored.</div>
                <div class="row">
                  <div><label>Account ID:</label><input type="text" id="sourceVaultCfAccountId" placeholder="32-char Cloudflare Account ID"></div>
                  <div><label>Worker Name:</label><input type="text" id="sourceVaultCfWorkerName" placeholder="pushin-mail-core"></div>
                </div>
                <label>Cloudflare API Token (used once, never stored):</label>
                <input type="password" id="sourceVaultCfApiToken" placeholder="Workers Scripts: Edit token">
                <div class="btn-bar">
                  <button type="button" class="small" id="sourceVaultCfUploadBtn">Generate &amp; Upload SECRET_VAULT_KEY</button>
                </div>
              </details>
              <details class="sub-details hidden" id="sourceVaultCliDetails">
                <summary>Or set via Terminal / CLI</summary>
                <div id="sourceVaultQuickDeployWrap">
                  <div class="hint">Re-run one-command quick-deploy (auto-generates <code>SECRET_VAULT_KEY</code> and preserves existing tokens):</div>
                  <div class="token-display">npx --yes github:Pushin-Mail/core</div>
                  <button type="button" class="secondary small" id="sourceCopyQuickDeployCmd">Copy Quick-Deploy Command</button>
                </div>
                <div class="hint" style="margin-top:8px;">From a local checkout or host CLI:</div>
                <div class="token-display" id="sourceVaultCliCmd">npx wrangler secret put SECRET_VAULT_KEY</div>
                <button type="button" class="secondary small" id="sourceCopyVaultCmd">Copy Command</button>
              </details>
              <div id="sourceVaultActionResult"></div>
              <div class="vault-alt-links">
                <span>Don&apos;t need direct mailbox sign-in?</span>
                <button type="button" class="secondary small" id="sourceVaultJumpWebhookBtn">Forwarding Webhook</button>
                <button type="button" class="secondary small" id="sourceVaultJumpRoutingBtn">Cloudflare Email Routing</button>
              </div>
            </div>
            <label for="sourceEmailInput">Your email address:</label>
            <div class="inline-row" style="margin-top:4px;">
              <input type="email" id="sourceEmailInput" placeholder="you@example.com" autocomplete="email">
              <button type="button" id="sourceDetectBtn">Continue</button>
            </div>
            <details class="sub-details" id="sourceManualPicker">
              <summary>Choose your provider instead</summary>
              <div class="channel-pills" id="sourceProviderPills"></div>
            </details>
            <div id="sourceSignInCard" class="notification-target hidden">
              <div class="notification-target-header">
                <strong id="sourceCardTitle">Provider</strong>
                <span id="sourceAccessBadge" class="badge ok">Read-only</span>
              </div>
              <div id="sourceUnsupportedBox" class="update-alert hidden"></div>
              <div class="hint" id="sourceMethodGuide"></div>
              <div id="sourceRegionWrap" class="hidden">
                <label>Zoho Region:</label>
                <select id="sourceRegionSelect">
                  <option value="com">Global (.com)</option>
                  <option value="eu">Europe (.eu)</option>
                  <option value="in">India (.in)</option>
                  <option value="au">Australia (.com.au)</option>
                  <option value="jp">Japan (.jp)</option>
                  <option value="ca">Canada (.ca)</option>
                </select>
              </div>
              <div id="sourceFormWrap">
                <div id="sourceFormGuideBox" class="source-guide-box">
                  <div class="source-guide-header">
                    <strong id="sourceFormGuideTitle">Where to get these values</strong>
                    <a id="sourceFormGuideLink" class="btn-link hidden" target="_blank" rel="noopener noreferrer">Open setup page ↗</a>
                  </div>
                  <div class="hint" id="sourceFormGuideSummary"></div>
                  <ol class="vault-steps" id="sourceFormGuideSteps"></ol>
                </div>
                <label id="sourcePasswordLabel">App Password:</label>
                <input type="password" id="sourcePasswordInput" placeholder="16-char app password">
                <details class="sub-details" id="sourceAdvancedDetails">
                  <summary>Server Settings</summary>
                  <div id="sourceImapFields">
                    <div class="row">
                      <div><label>IMAP Host:</label><input type="text" id="sourceHostInput" placeholder="imap.example.com"></div>
                      <div><label>Port:</label><input type="number" id="sourcePortInput" value="993"></div>
                    </div>
                    <label class="inline-check"><input type="checkbox" id="sourceTlsInput" checked> Use TLS</label>
                  </div>
                  <div id="sourceJmapFields" class="hidden">
                    <label>JMAP Origin URL:</label><input type="text" id="sourceOriginInput" placeholder="https://api.fastmail.com">
                  </div>
                </details>
                <div class="btn-bar">
                  <button type="button" id="sourceConnectBtn">Connect Mailbox</button>
                  <button type="button" class="secondary small" id="sourceJumpForwardBtn">Use Forwarding Instead</button>
                </div>
                <div class="hint hidden" id="sourceVaultFormHint">Set <code>SECRET_VAULT_KEY</code> above to enable saving mailbox credentials.</div>
              </div>
              <div id="sourceOAuthWrap" class="hidden">
                <div id="sourceGmailTestingWarn" class="test-result fail hidden">Google Cloud Testing mode expires refresh tokens every 7 days. For non-expiring personal Gmail setup, use App Password (IMAP).</div>
                <div id="sourceOutlookNotice" class="test-result warn hidden"></div>
                <details id="sourceOAuthCredsDetails" class="oauth-setup-card needs-setup" open>
                  <summary><strong id="sourceOAuthSetupTitle">OAuth App Setup</strong><span id="sourceOAuthSetupBadge" class="badge warn">Setup required</span></summary>
                  <div class="hint" id="sourceOAuthWhy"></div>
                  <div class="btn-bar" id="sourceOAuthLinksBar"></div>
                  <ol class="vault-steps" id="sourceOAuthSteps"></ol>
                  <div id="sourceRedirectUriWrap">
                    <label>OAuth Redirect URI:</label>
                    <div class="token-display" id="sourceOAuthRedirectUri"></div>
                    <button type="button" class="secondary small" id="sourceCopyRedirectBtn">Copy Redirect URI</button>
                  </div>
                  <div id="sourceHomepageUrlWrap" class="hidden">
                    <label>Homepage URL:</label>
                    <div class="token-display" id="sourceOAuthHomepageUrl"></div>
                    <button type="button" class="secondary small" id="sourceCopyHomepageBtn">Copy Homepage URL</button>
                  </div>
                  <div class="row">
                    <div><label id="sourceOAuthClientIdLabel" for="sourceOAuthClientIdInput">Client ID:</label><input type="text" id="sourceOAuthClientIdInput" placeholder="OAuth Client ID"></div>
                    <div id="sourceOAuthSecretWrap"><label id="sourceOAuthSecretLabel" for="sourceOAuthSecretInput">Client Secret (optional):</label><input type="password" id="sourceOAuthSecretInput" placeholder="OAuth Client Secret"></div>
                  </div>
                  <div id="sourceOAuthTenantWrap" class="hidden">
                    <label id="sourceOAuthTenantLabel" for="sourceOAuthTenantInput">Directory (tenant) ID (optional — for single-tenant org apps):</label>
                    <input type="text" id="sourceOAuthTenantInput" placeholder="Leave blank for common, or paste org tenant GUID / domain">
                  </div>
                  <div class="hint" id="sourceOAuthEnvHint"></div>
                  <div class="btn-bar">
                    <button type="button" class="secondary small" id="sourceSaveOAuthAppBtn">Save OAuth App</button>
                    <button type="button" class="danger small hidden" id="sourceClearOAuthAppBtn">Remove Saved Credentials</button>
                  </div>
                  <div class="vault-alt-links" id="sourceOAuthAltRow">
                    <span>Prefer not to register an OAuth app?</span>
                    <button type="button" class="secondary small hidden" id="sourceOAuthSwitchAltModeBtn"></button>
                    <button type="button" class="secondary small" id="sourceOAuthJumpForwardBtn">Use Email Forwarding Instead</button>
                  </div>
                </details>
                <div class="btn-bar">
                  <span id="sourceOAuthStatusBadge" class="badge warn">Setup required — Client ID missing</span>
                  <button type="button" id="sourceOAuthActionBtn">Sign In</button>
                </div>
                <div class="hint hidden" id="sourceOAuthBlockedHint">Complete the one-time OAuth App setup above and click Save OAuth App to enable sign-in.</div>
                <div class="hint hidden" id="sourceVaultOAuthHint">Set <code>SECRET_VAULT_KEY</code> above to enable saving OAuth credentials.</div>
                <div id="sourceDeviceBox" class="notification-target hidden">
                  <div class="hint">Copy this code, open Microsoft, then paste it and approve read-only access:</div>
                  <div class="token-display" id="sourceDeviceCode"></div>
                  <div class="btn-bar"><button type="button" id="sourceDeviceCopyBtn">Copy code</button><a id="sourceDeviceLink" class="btn-link" href="https://microsoft.com/devicelogin" target="_blank" rel="noopener noreferrer">Open Microsoft ↗</a></div>
                  <div class="hint" id="sourceDeviceStatus">Waiting...</div>
                </div>
              </div>
              <details class="sub-details" id="sourceNameFoldersDetails">
                <summary>Name and folders (optional)</summary>
                <div class="row">
                  <div><label for="sourceLabelInput">Mailbox name:</label><input type="text" id="sourceLabelInput" placeholder="Work / Personal"></div>
                  <div><label for="sourceFoldersInput">Folders or labels to watch:</label><input type="text" id="sourceFoldersInput" value="INBOX" placeholder="INBOX"></div>
                </div>
              </details>
              <details class="sub-details hidden" id="sourceOtherWays">
                <summary>Other ways to connect</summary>
                <div class="tab-bar" id="sourceAuthModeTabs"></div>
                <div id="sourceCompanionBox" class="hidden">
                  <div class="hint" id="sourceCompanionHint"></div>
                  <div class="token-display" id="sourceCompanionCmd"></div>
                  <button type="button" class="secondary small" id="sourceCompanionCopyBtn">Copy Command</button>
                </div>
              </details>
            </div>
            <div id="sourceActionResult"></div>
            <h3>Connected Mailboxes</h3>
            <div id="connectedSourcesEmpty" class="empty-state">No signed-in mailboxes yet. Enter your email address above, or use Forwarding Webhook / Cloudflare Email Routing.</div>
            <div id="connectedSourcesList"></div>
          </div>
        </div>
        <div class="tab-panel hidden" id="guideTabWebhook">
          <ol>
            <li>Create a free inbound address on <a href="https://www.cloudmailin.com" target="_blank" rel="noopener noreferrer"><strong>CloudMailin</strong></a> or <a href="https://resend.com/docs/dashboard/receiving/introduction" target="_blank" rel="noopener noreferrer"><strong>Resend Inbound</strong></a>.</li>
            <li>Set the forwarding webhook target URL to:
              <div class="token-display" id="quickIngestUrl"></div>
              <button type="button" class="small" id="quickCopyIngest">Copy Webhook URL</button>
            </li>
            <li>Forward emails from <a href="https://outlook.live.com/mail/0/options/mail/forwarding" target="_blank" rel="noopener noreferrer"><strong>Outlook.com Forwarding</strong></a> or <a href="https://mail.google.com/mail/u/0/#settings/fwdandpop" target="_blank" rel="noopener noreferrer"><strong>Gmail Forwarding</strong></a> to that inbound address.</li>
          </ol>
          <details class="sub-details" id="orgWebhookRecipesDetails">
            <summary>Work or school blocks external forwarding? Use Google Apps Script or Power Automate</summary>
            <div class="hint">These run inside your Google Workspace or Microsoft 365 account using official first-party connectors and POST new emails to your protected Message Webhook URL (confirm your organization allows outbound webhooks to your server).</div>
            <label>Message Webhook URL (<code>POST /inbound/message</code>):</label>
            <div class="token-display" id="quickMessageIngestUrl"></div>
            <button type="button" class="secondary small" id="quickCopyMessageIngest">Copy Message Webhook URL</button>
            <details class="sub-details" id="appsScriptRecipeDetails">
              <summary>Google Workspace / Gmail: Google Apps Script</summary>
              <ol class="vault-steps">
                <li>Open <a href="https://script.google.com" target="_blank" rel="noopener noreferrer">Google Apps Script ↗</a> and create a new project.</li>
                <li>Paste the script below, run <code>pollInboxToPushinMail</code> once to authorize Gmail access, then open <strong>Triggers → Add Trigger</strong> and schedule it every 5 minutes.</li>
              </ol>
              <pre class="token-display" id="appsScriptTemplate" style="white-space:pre-wrap;"></pre>
              <button type="button" class="secondary small" id="copyAppsScriptBtn">Copy Apps Script</button>
            </details>
            <details class="sub-details" id="powerAutomateRecipeDetails">
              <summary>Microsoft 365 / Outlook: Power Automate</summary>
              <ol class="vault-steps">
                <li>Open <a href="https://make.powerautomate.com" target="_blank" rel="noopener noreferrer">Power Automate ↗</a> → <strong>Create → Automated cloud flow</strong> with trigger <strong>When a new email arrives (V3)</strong>.</li>
                <li>Add an <strong>HTTP</strong> action (requires a Power Automate <strong>Premium</strong> connector license; check whether your work/school plan includes it): Method <code>POST</code>, URI = your Message Webhook URL above, Header <code>Content-Type: application/json</code>. Click <strong>Body → fx (Expression)</strong> and paste the JSON-safe expression below (swap <code>bodyPreview</code> for an <strong>Html to text</strong> output if you want longer bodies).</li>
              </ol>
              <pre class="token-display" id="powerAutomateBodyTemplate" style="white-space:pre-wrap;"></pre>
              <button type="button" class="secondary small" id="copyPowerAutomateBtn">Copy Power Automate Body</button>
            </details>
          </details>
        </div>
        <div class="tab-panel hidden" id="guideTabRouting">
          <ol>
            <li>Open <a href="https://dash.cloudflare.com" target="_blank" rel="noopener noreferrer">Cloudflare Dashboard</a> &rarr; your domain &rarr; <strong>Email &rarr; Email Routing</strong>.</li>
            <li>Add a routing rule (or catch-all) with action <strong>Send to a Worker</strong> and select this Worker.</li>
            <li>No webhook token is needed for native Email Routing.</li>
          </ol>
        </div>
      </div>
    </section>

    <section class="section" id="plainBoxesSection">
      <h2>What emails should notify you?</h2>
      <div class="hint">Describe wanted and unwanted emails in plain language. Anything not described in &ldquo;Notify me about&rdquo; counts as &ldquo;Don&apos;t notify me about&rdquo;. Leave &ldquo;Notify me about&rdquo; empty to use the default urgent categories minus anything in &ldquo;Don&apos;t notify me about&rdquo;.</div>
      <div id="customPromptOverrideWarning" class="test-result warn hidden">
        Your custom prompt under Advanced is currently overriding these boxes.
        <button type="button" class="secondary small" id="useBoxesOverCustomPrompt">Use these boxes instead</button>
      </div>
      <div id="advancedCategoriesNotice" class="test-result info hidden">
        You are using custom categories configured under Advanced. Edit them there, or switch to simple boxes.
        <button type="button" class="secondary small" id="switchToPlainBoxes">Switch to simple boxes</button>
      </div>
      <div id="plainTwoBoxWrap">
        <label for="boxNotifyMe">Notify me about:</label>
        <textarea class="compact" id="boxNotifyMe" placeholder="Clients who are upset, failed payments, deliveries arriving today"></textarea>
      </div>
      <div id="priorityBoxesWrap" class="hidden">
        <div id="boxCriticalWrap" class="hidden">
          <div class="notification-target-header">
            <label for="boxCritical" style="margin-top:10px;">Critical (loud):</label>
            <label class="inline-check" style="margin-top:10px;"><input type="checkbox" id="boxCriticalQuietOverride" checked> Break through quiet hours</label>
          </div>
          <textarea class="compact" id="boxCritical" placeholder="Production outages, security lockouts, urgent family calls"></textarea>
        </div>
        <div id="boxImportantWrap" class="hidden">
          <label for="boxImportant">Important (normal alert):</label>
          <textarea class="compact" id="boxImportant" placeholder="Clients who are upset, failed payments, approvals"></textarea>
        </div>
        <div id="boxNormalWrap" class="hidden">
          <label for="boxNormal">Normal (quiet alert):</label>
          <textarea class="compact" id="boxNormal" placeholder="Deliveries arriving today, thread replies"></textarea>
        </div>
        <div class="btn-bar">
          <button type="button" class="pill" id="addCriticalBoxBtn">+ Add Critical</button>
          <button type="button" class="pill" id="addImportantBoxBtn">+ Add Important</button>
          <button type="button" class="pill" id="addNormalBoxBtn">+ Add Normal</button>
        </div>
      </div>
      <div id="priorityCombineConfirm" class="test-result warn hidden" style="white-space:normal;">
        <div><strong>Turn off priorities?</strong> This will combine your alerting boxes into &ldquo;Notify me about&rdquo;:</div>
        <pre class="token-display" id="priorityCombinePreview" style="white-space:pre-wrap;"></pre>
        <div class="btn-bar">
          <button type="button" class="small" id="priorityCombineConfirmBtn">Combine &amp; turn off priorities</button>
          <button type="button" class="secondary small" id="priorityCombineCancelBtn">Cancel</button>
        </div>
      </div>
      <label for="boxDontNotify">Don&apos;t notify me about:</label>
      <textarea class="compact" id="boxDontNotify" placeholder="Newsletters, sales, LinkedIn"></textarea>
      <label class="inline-check"><input type="checkbox" id="usePriorityBoxes"> Use priority levels (Critical, Important, Normal)</label>
      <div class="inline-row" style="margin-top:10px;">
        <select id="previewSourceSelect" style="flex:1 1 200px;">
          <option value="">Built-in sample emails (3)</option>
        </select>
        <button type="button" class="secondary" id="previewBoxesBtn">Preview</button>
      </div>
      <div class="hint" id="previewAiCallEstimate">Will make up to 3 AI calls using your current unsaved boxes (nothing is saved, stored, or sent).</div>
      <div id="previewBoxesResults"></div>
    </section>

    <section class="section" id="stage1Section">
      <h2>Skip the LLM for clear emails</h2>
      <div class="hint">Off by default. Uses a fast Stage 1 decision model before your LLM. Decisions from this model have <strong>no AI summary</strong> — alerts show the email text instead.</div>
      <label class="inline-check"><input type="checkbox" id="cascadeEnabled"> Skip the LLM for clear emails</label>
      <div class="row" style="margin-top:8px;">
        <div>
          <label for="cascadeProvider">Decision model source:</label>
          <select id="cascadeProvider">
            <option value="local-decision">Local keyword classifier (built-in)</option>
            <option value="cloudflare">Cloudflare Workers AI (@cf/cloudflare/clef-flash)</option>
            <option value="system-one">Self-hosted System One server (POST /v1/systemone)</option>
          </select>
        </div>
        <div>
          <label for="cascadePreset">Confidence preset:</label>
          <select id="cascadePreset">
            <option value="cautious">Cautious (silent &gt;= 95%, alert &gt;= 90%)</option>
            <option value="balanced">Balanced (silent &gt;= 92%, alert &gt;= 85%)</option>
            <option value="aggressive">Aggressive (silent &gt;= 88%, alert &gt;= 78%)</option>
          </select>
          <div class="hint">Checked with Clef-flash on a small sample. Other decision models may save less or make more mistakes.</div>
        </div>
      </div>
      <div id="cascadeServerFields" class="hidden">
        <div class="row">
          <div>
            <label for="cascadeBaseUrl">Decision Server URL:</label>
            <input type="text" id="cascadeBaseUrl" placeholder="http://127.0.0.1:8011">
          </div>
          <div>
            <label for="cascadeModel">Decision Model:</label>
            <input type="text" id="cascadeModel" placeholder="opendecider-nano">
          </div>
        </div>
        <div id="cascadeBaseUrlWarning" class="test-result warn hidden"></div>
        <label for="cascadeApiKey">Decision Server API Key (optional for localhost/private addresses):</label>
        <input type="password" id="cascadeApiKey" placeholder="Required for public HTTPS servers">
        <div class="hint">Servers do not give equal results (for example, Ollama&apos;s <code>/v1/systemone</code> builds a different prompt than OpenDecider). A saved key is only sent to the host it was saved for.</div>
      </div>
      <div class="hint" id="cascadeDestinationNote">When enabled, email text is sent to Cloudflare Workers AI (@cf/cloudflare/clef-flash). Uncertain emails and errors go to your configured LLM.</div>
      <div class="hint hidden" id="cascadeCustomNote"></div>
      <div class="test-result warn hidden" id="cascadeLockedNote">Your organization locks these Stage 1 settings. Changes here will not override the organization policy.</div>
    </section>

    <section class="section" id="mobileDevicesSection" aria-labelledby="phonesHeading">
      <h2 id="phonesHeading" tabindex="-1">Mobile devices</h2>
      <div class="hint">Pair the Pushin Mail app on your phone to get encrypted alerts from this server.</div>
      <div id="phoneMemberNote" class="test-result info hidden">Only an organization admin can pair or remove phones, so those buttons are not shown to you.</div>
      <div id="phoneHttpsNote" class="test-result warn hidden">Pairing needs HTTPS, so the phone&apos;s access token and encryption key stay private. Open Settings through an https:// address to pair a phone. You can still remove phones here.</div>
      <div id="phoneVaultNotice" class="test-result warn hidden">
        <div>Before you can pair a phone, this server needs an encryption key (<code>SECRET_VAULT_KEY</code>). You set it up once, and it also protects mailbox sign-ins.</div>
        <button type="button" class="small" id="phoneVaultBtn">Set Up Encryption Key</button>
      </div>
      <div id="phoneStatus" role="status"></div>
      <div id="pairingPanel" class="pairing-panel hidden">
        <div id="pairingQr" class="pairing-qr"></div>
        <div>
          <strong>Scan this code with the Pushin Mail app</strong>
          <p class="hint">This page updates when the phone is paired. On Cloudflare, that can take about a minute.</p>
          <p class="hint">Keep the code private. It works once, but it also shows the key that encrypts this phone&apos;s alerts. If someone else saw or photographed it, remove the phone and pair again.</p>
          <p id="pairingCountdown" role="timer"></p>
          <button type="button" class="secondary small" id="hidePairingBtn">Hide Code</button>
        </div>
      </div>
      <div class="btn-bar"><button type="button" class="hidden" id="pairPhoneBtn">Pair a Phone</button></div>
      <div id="phoneListEmpty" class="empty-state">No paired phones yet.</div>
      <ul id="phoneList" class="phone-list"></ul>
    </section>

    <section class="section" id="targetsSection">
      <h2>Notification Targets</h2>
      <div id="targetsEmpty" class="empty-state hidden">No notification targets added yet. Use a Quick Start pill above or click Add Target.</div>
      <div id="targetsContainer"></div>
      <div class="btn-bar">
        <button type="button" id="addTarget">Add Target</button>
        <button type="button" id="saveSettings">Save All Settings</button>
        <button type="button" class="secondary" id="exportSettings">Export JSON</button>
        <button type="button" class="secondary" id="importSettings">Import JSON</button>
        <input type="file" id="importFileInput" accept=".json,application/json" class="hidden">
        <button type="button" class="secondary" id="resetSettings">Reset Defaults</button>
      </div>
      <div id="notificationTests"></div>
    </section>

    <section class="section">
      <h2>Test Pipeline</h2>
      <div class="preset-pills">
        <button type="button" class="pill" data-preset="urgent">Sample: Urgent Reply</button>
        <button type="button" class="pill" data-preset="newsletter">Sample: Newsletter</button>
        <button type="button" class="pill" data-preset="outage">Sample: Outage</button>
      </div>
      <div class="row">
        <div><label>Test Sender:</label><input type="text" id="testSender" value="ceo@company.com"></div>
        <div><label>Test Recipient (To):</label><input type="text" id="testTo" value="you@company.com"></div>
      </div>
      <label>Test Subject:</label><input type="text" id="testSubject" value="Re: Contract approval needed">
      <label>Test Body:</label><textarea class="compact" id="testBody">Please review and reply before 5pm today.</textarea>
      <div class="btn-bar">
        <button type="button" id="testAI">Test AI Dry Run</button>
        <button type="button" id="testInbound">Test Full Pipeline</button>
      </div>
      <details class="sub-details">
        <summary>Test Message / Chat Envelope</summary>
        <div class="preset-pills">
          <button type="button" class="pill" data-msg-preset="chatOutage">Sample: Chat Outage</button>
          <button type="button" class="pill" data-msg-preset="groupNoise">Sample: Group Noise</button>
          <button type="button" class="pill" data-msg-preset="eventAlert">Sample: Event Alert</button>
        </div>
        <div class="row">
          <div><label>Source Kind:</label><select id="msgKind"><option value="chat">chat</option><option value="event">event</option><option value="notification">notification</option><option value="email">email</option></select></div>
          <div><label>Provider:</label><input type="text" id="msgProvider" value="telegram"></div>
          <div><label>Conversation Type:</label><select id="msgConvType"><option value="dm">dm</option><option value="group">group</option><option value="channel">channel</option><option value="broadcast">broadcast</option></select></div>
        </div>
        <div class="row">
          <div><label>Sender:</label><input type="text" id="msgSender" value="@alice"></div>
          <div><label>Conversation ID:</label><input type="text" id="msgConvId" value="chat-oncall"></div>
          <div><label>Conversation Name:</label><input type="text" id="msgConvName" value="On-Call"></div>
        </div>
        <div class="row">
          <label class="inline-check"><input type="checkbox" id="msgMention"> Mentions Me</label>
          <label class="inline-check"><input type="checkbox" id="msgReply"> Reply To Me</label>
          <label class="inline-check"><input type="checkbox" id="msgSystem"> System Event</label>
        </div>
        <label>Quoted Message (optional):</label><input type="text" id="msgQuoted" placeholder="Previous message snippet">
        <label>Message Text:</label><textarea class="compact" id="msgBody">prod db is down right now</textarea>
        <div class="btn-bar">
          <button type="button" id="testMessageDry">Test Message Dry Run</button>
          <button type="button" id="testMessageFull">Test Message Full Pipeline</button>
        </div>
      </details>
      <div id="testResults"></div>
    </section>

    <section class="section">
      <h2>Protected URLs</h2>
      <label>Admin URL:</label>
      <div class="token-display" id="adminUrl"></div>
      <div class="hint hidden" id="adminUrlNote">Signed in via HttpOnly cookie — paste your token in Token &amp; Session to generate a tokenized bookmark link.</div>
      <label>Webhook Ingest URL (<a href="https://www.cloudmailin.com" target="_blank" rel="noopener noreferrer">CloudMailin</a> / <a href="https://resend.com/docs/dashboard/receiving/introduction" target="_blank" rel="noopener noreferrer">Resend Inbound</a>):</label>
      <div class="token-display" id="ingestUrl"></div>
      <label>Message Webhook URL (Webhooks / <a href="https://n8n.io" target="_blank" rel="noopener noreferrer">n8n</a> / <a href="https://zapier.com" target="_blank" rel="noopener noreferrer">Zapier</a> / Custom Relays):</label>
      <div class="token-display" id="ingestMessageUrl"></div>
      <div class="btn-bar">
        <button type="button" class="small" id="copyAdminUrl">Copy Admin URL</button>
        <button type="button" class="small" id="copyIngestUrl">Copy Ingest URL</button>
        <button type="button" class="small" id="copyIngestMessageUrl">Copy Message URL</button>
        <button type="button" class="secondary small" id="rotateIngest">Rotate Ingest Token</button>
      </div>
      <div class="hint hidden" id="envPinnedHint"></div>
    </section>

    <details class="section section-details" id="aiConfigSection">
      <summary>AI Configuration</summary>
      <div class="details-body">
        <div class="row">
          <div><label>Provider:</label><select id="aiProvider"></select></div>
          <div>
            <label>Sensitivity:</label>
            <select id="sensitivity">
              <option value="low">Low (Fewer alerts)</option>
              <option value="balanced">Balanced (Default)</option>
              <option value="high">High (More alerts)</option>
            </select>
          </div>
        </div>
        <div class="hint hidden" id="aiProviderLinks"></div>
        <div class="hint hidden" id="aiSwitchNote"></div>
        <div class="hint hidden" id="aiRetiredNote">
          <span id="aiRetiredText"></span>
          <button type="button" class="secondary small" id="aiRetiredSwitch">Switch model</button>
        </div>
        <div class="hint hidden" id="aiActiveModelNote"></div>
        <div id="openaiPresetsWrap" class="hidden">
          <label>Quick Host Presets:</label>
          <div class="preset-pills" id="openaiPresets"></div>
        </div>
        <div id="ollamaPresetsWrap" class="hidden">
          <label>Ollama Address Suggestions:</label>
          <div class="hint" id="ollamaSuggestionHint"></div>
          <div class="preset-pills" id="ollamaPresets"></div>
        </div>
        <div class="btn-bar">
          <button type="button" id="testAiConnectionBtn">Test Connection</button>
          <button type="button" class="secondary small" id="loadAiModelsBtn">Load Available Models</button>
        </div>
        <div id="aiConnectionResult"></div>
        <label>Models (fallback order):</label>
        <div id="aiModelList" class="model-list"></div>
        <div class="inline-row" style="margin-top:6px;">
          <input type="text" id="aiModelPickerInput" list="aiModelSuggestions" placeholder="Search loaded models or type a model name">
          <button type="button" class="secondary small" id="addAiModelBtn">Add Model</button>
        </div>
        <datalist id="aiModelSuggestions"></datalist>
        <div id="aiModelListResult"></div>
        <details class="sub-details">
          <summary>Manual comma-separated list</summary>
          <input type="text" id="aiModels" placeholder="Leave blank to use recommended models">
        </details>
        <div class="hint" id="aiModelsHint"></div>
        <button type="button" class="secondary small" id="useDefaultModels">Use Recommended Models</button>
        <label class="inline-check" style="margin-top:8px;"><input type="checkbox" id="aiAutoSelectModel"> Allow picking a replacement from the provider's live model list</label>
        <div class="hint" id="aiAutoSelectHint">Off by default. Cost and alert quality may change. Used only when every configured model is retired or not found and no listed replacement works. Not used for organization-locked models or Cloudflare Workers AI (no live model list).</div>
        <div id="gatewayWrap">
          <label>AI Gateway ID (optional — <a href="https://dash.cloudflare.com/?to=/:account/ai/ai-gateway" target="_blank" rel="noopener noreferrer">Cloudflare AI Gateway</a>):</label>
          <input type="text" id="aiGatewayId" placeholder="Optional — leave blank for direct Workers AI">
        </div>
        <div id="baseUrlWrap" class="hidden">
          <label>API Base URL:</label>
          <input type="text" id="aiBaseUrl" placeholder="https://api.openai.com/v1">
          <div id="aiBaseUrlWarning" class="test-result warn hidden"></div>
        </div>
        <div id="apiKeyWrap" class="hidden">
          <label id="apiKeyLabel">API Key:</label>
          <div class="hint hidden" id="envAiKeyBadge"></div>
          <input type="password" id="aiApiKey" placeholder="Provider API Key (or set via env secret)">
        </div>
        <div class="row">
          <div><label>Temperature:</label><input type="number" step="0.1" min="0" max="2" id="aiTemperature"></div>
          <div><label>Max Body Characters:</label><input type="number" min="200" max="20000" id="maxBodyLength"></div>
          <div>
            <label for="aiFailureMode">When AI is unavailable:</label>
            <select id="aiFailureMode">
              <option value="retry">Retry later, keep mail (default)</option>
              <option value="rules_only">Rules only (skip unclassified)</option>
              <option value="low_priority">Send unclassified as low priority</option>
            </select>
          </div>
        </div>
      </div>
    </details>

    <details class="section section-details">
      <summary>Pre-Triage Rules &amp; Quiet Hours</summary>
      <div class="details-body">
        <div class="row">
          <div><label>Always Urgent Senders:</label><textarea class="compact" id="alwaysUrgentSenders" placeholder="boss@company.com, @bank.com"></textarea></div>
          <div><label>Never Urgent Senders:</label><textarea class="compact" id="neverUrgentSenders" placeholder="noreply@*, newsletter@*"></textarea></div>
        </div>
        <div class="row">
          <div><label>Always Urgent Conversations:</label><textarea class="compact" id="alwaysUrgentConversations" placeholder="name:Project Falcon, id:oncall"></textarea></div>
          <div><label>Ignore Conversations:</label><textarea class="compact" id="ignoreConversations" placeholder="name:digest-ignore, id:random"></textarea></div>
        </div>
        <div class="row">
          <div><label>Urgent Keywords (or /regex/i):</label><textarea class="compact" id="urgentKeywords" placeholder="OUTAGE, verification code"></textarea></div>
          <div><label>Ignore Keywords (or /regex/i):</label><textarea class="compact" id="ignoreKeywords" placeholder="unsubscribe, weekly digest"></textarea></div>
        </div>
        <label class="inline-check"><input type="checkbox" id="quietEnabled"> Enable Quiet Hours</label>
        <div class="row">
          <div><label>Start:</label><input type="time" id="quietStart" value="22:00"></div>
          <div><label>End:</label><input type="time" id="quietEnd" value="07:00"></div>
          <div>
            <label>Timezone Offset (minutes) <span id="quietOffsetLabel" class="badge">UTC+00:00</span></label>
            <div class="inline-row">
              <input type="number" id="quietOffset" placeholder="0">
              <button type="button" class="secondary small" id="useBrowserTz">Use My Timezone</button>
            </div>
          </div>
        </div>
        <label class="inline-check"><input type="checkbox" id="quietAllowRules"> Allow priority sender/keyword rules during quiet hours</label>
      </div>
    </details>

    <details class="section section-details" id="advancedSettingsDetails">
      <summary>Advanced: Prompt &amp; Categories</summary>
      <div class="details-body">
        <label>Prompt (supports {{sender}}, {{subject}}, {{body}}, {{to}}, {{date}}):</label>
        <textarea id="urgencyPrompt"></textarea>
        <div class="row">
          <div><label>Default Priority (-2 quiet to 2 emergency):</label><input type="number" id="defaultPriority" min="-2" max="2"></div>
          <div><label>Default Sound:</label><input type="text" id="defaultSound" list="soundList" placeholder="siren"></div>
        </div>
        <label class="inline-check"><input type="checkbox" id="summarize"> Summarize email with AI (when off or using a decision model, push full message with sender/recipient details)</label>
        <label class="inline-check"><input type="checkbox" id="includeReason"> Include AI reason in notification</label>
        <label class="inline-check"><input type="checkbox" id="includeAccountType"> Include account category in notification</label>
        <label class="inline-check"><input type="checkbox" id="notifyOnError"> Notify enabled targets if triage fails</label>
        <label for="alertHistory">Alert history (kept on your server for the phone app, newest 200):</label>
        <select id="alertHistory">
          <option value="auto">Automatic (default)</option>
          <option value="sent">Sent alerts only</option>
          <option value="all">Sent alerts, plus a short preview of skipped messages</option>
          <option value="off">Off</option>
        </select>
        <p class="hint">Turning history off keeps alerts that are already saved.</p>
        <div class="btn-bar">
          <button type="button" class="danger small" id="deleteAlertHistory">Delete Saved Alerts</button>
          <span class="hint" id="deleteAlertHistoryStatus" role="status"></span>
        </div>
        <button type="button" id="updatePrompt">Update Prompt Only</button>
        <h3>Categorized Prompt Profile</h3>
        <label class="inline-check"><input type="checkbox" id="preferPromptProfile"> Prefer Categorized Prompt Profile over raw urgency prompt</label>
        <div id="profileCategoriesContainer"></div>
        <div class="btn-bar">
          <button type="button" class="secondary small" id="loadDefaultProfile">Load Default Categories</button>
          <button type="button" class="secondary small" id="addCategory">Add Category</button>
        </div>
      </div>
    </details>

    <details class="section section-details" id="softwareUpdatesSection">
      <summary>Software Updates <span id="updateSectionBadge" class="badge">Not checked</span></summary>
      <div class="details-body">
        <div class="update-meta-grid">
          <div class="update-meta-card"><span class="hint">Current version</span><strong id="updateCurrentVersion">Untracked (source deploy)</strong></div>
          <div class="update-meta-card"><span class="hint">Latest signed release</span><strong id="updateLatestVersion">Not checked</strong></div>
          <div class="update-meta-card"><span class="hint">Runtime</span><strong id="updateRuntimeLabel">-</strong></div>
        </div>
        <div class="hint" id="updateCommitSummary">Not checked yet</div>
        <div class="hint hidden" id="updateMemoryLine"></div>
        <div class="update-alert hidden" id="updateAlertBox"></div>
        <div class="btn-bar">
          <button type="button" class="secondary" id="updateCheckBtn">Check Now</button>
          <button type="button" id="updateApplyBtn" disabled>Update to Latest</button>
          <button type="button" class="danger hidden" id="updateRollbackBtn">Rollback</button>
          <a class="hidden" id="updateDashboardLink" target="_blank" rel="noopener noreferrer">Open Deployment Dashboard</a>
          <a class="hidden" id="updateCompareLink" target="_blank" rel="noopener noreferrer">View Diff on GitHub</a>
        </div>
        <div id="updateActionResult"></div>

        <h3>Auto-Update</h3>
        <label class="inline-check"><input type="checkbox" id="updateAutoEnabled"> Enable automatic updates (off by default)</label>
        <div class="row">
          <div>
            <label>Check cadence:</label>
            <select id="updateCadence">
              <option value="6h">Every 6 hours</option>
              <option value="daily">Daily (04:00 UTC)</option>
              <option value="weekly">Weekly (Sun 04:00 UTC)</option>
            </select>
          </div>
          <label class="inline-check" style="margin-top: 28px;"><input type="checkbox" id="updateNotifySuccess"> Notify on successful auto-update</label>
        </div>
        <button type="button" class="secondary small" id="updateSaveConfigBtn">Save Auto-Update Settings</button>

        <h3>Update Credentials</h3>
        <div class="hint" id="updateVaultBadge">Stored in dedicated non-exported key (set SECRET_VAULT_KEY to encrypt)</div>
        <div id="cfCredsGroup" class="hidden">
          <div class="hint">Create a scoped token at <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">Cloudflare API Tokens</a> with <strong>Workers Scripts: Edit</strong> permission.</div>
          <div class="row">
            <div><label>Account ID <span id="cfAccountIdBadge" class="badge env-pinned-tag">Not set</span></label><input type="text" id="cfAccountId" placeholder="32-char Cloudflare Account ID"></div>
            <div><label>Worker Name <span id="cfWorkerNameBadge" class="badge env-pinned-tag">Not set</span></label><input type="text" id="cfWorkerName" placeholder="pushin-mail-core"></div>
          </div>
          <label>Cloudflare API Token <span id="cfApiTokenBadge" class="badge env-pinned-tag">Not set</span></label>
          <input type="password" id="cfApiToken" placeholder="Workers Scripts: Edit token">
        </div>
        <div id="vercelCredsGroup" class="hidden">
          <label>Deploy Hook URL <span id="vercelDeployHookUrlBadge" class="badge env-pinned-tag">Not set</span></label>
          <input type="password" id="vercelDeployHookUrl" placeholder="https://api.vercel.com/v1/integrations/deploy/...">
          <div class="row">
            <div><label>Vercel Token <span id="vercelTokenBadge" class="badge env-pinned-tag">Not set</span></label><input type="password" id="vercelToken" placeholder="Optional API token"></div>
            <div><label>Project ID <span id="vercelProjectIdBadge" class="badge env-pinned-tag">Not set</span></label><input type="text" id="vercelProjectId" placeholder="prj_..."></div>
            <div><label>Team ID (optional) <span id="vercelTeamIdBadge" class="badge env-pinned-tag">Not set</span></label><input type="text" id="vercelTeamId" placeholder="team_..."></div>
          </div>
        </div>
        <div id="denoCredsGroup" class="hidden">
          <div class="row">
            <div><label>Deno Deploy Token <span id="denoDeployTokenBadge" class="badge env-pinned-tag">Not set</span></label><input type="password" id="denoDeployToken" placeholder="ddp_..."></div>
            <div><label>Project ID <span id="denoDeployProjectIdBadge" class="badge env-pinned-tag">Not set</span></label><input type="text" id="denoDeployProjectId" placeholder="Deno Deploy project ID"></div>
          </div>
        </div>
        <div id="webhookCredsGroup" class="hidden">
          <div class="row">
            <div><label>Custom Deploy Webhook URL <span id="updateWebhookUrlBadge" class="badge env-pinned-tag">Not set</span></label><input type="text" id="updateWebhookUrl" placeholder="https://hooks.example.com/deploy"></div>
            <div><label>Webhook HMAC Secret <span id="updateWebhookSecretBadge" class="badge env-pinned-tag">Not set</span></label><input type="password" id="updateWebhookSecret" placeholder="Optional signing secret"></div>
          </div>
        </div>
        <label class="inline-check"><input type="checkbox" id="updateUseOnce"> Use once — don&apos;t save credentials</label>
        <div class="btn-bar">
          <button type="button" class="secondary small" id="updateSaveCredsBtn">Save Credentials</button>
          <button type="button" class="secondary small" id="updateClearCredsBtn">Clear Saved Credentials</button>
        </div>

        <h3>Manual CLI Fallback</h3>
        <div class="token-display" id="updateCliFallback">npx --yes github:Pushin-Mail/core</div>
        <button type="button" class="small" id="updateCopyCliBtn">Copy CLI Command</button>
      </div>
    </details>
  </div>

  <datalist id="soundList"></datalist>

  <div class="sticky-save-bar hidden" id="saveBar">
    <div class="sticky-save-inner">
      <div id="saveToast" class="save-status">All changes saved</div>
      <button type="button" id="stickySaveBtn">Save All Settings (Ctrl+S)</button>
    </div>
  </div>

  <script src="/settings/form-state.js"></script>
  <script>${settingsUiHelpers}
${settingsNtfyTargetScript}
${settingsTargetScript}
${settingsProfileScript}
${settingsTestPipelineScript}
${settingsUpdateScript}
${settingsVaultSetupScript}
${settingsSourceGuidesScript}
${settingsSourcesScript}
${settingsAiControlsScript}
${settingsQrScript}
${settingsMobileDevicesScript}
${settingsClientScript}</script>
</body>
</html>`;
