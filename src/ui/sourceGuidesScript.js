export const settingsSourceGuidesScript = `
  const ZOHO_PORTALS_BY_REGION = {
    com: {
      label: 'Global (.com)',
      imapHost: 'imappro.zoho.com',
      apiConsoleUrl: 'https://api-console.zoho.com/',
      appPasswordUrl: 'https://accounts.zoho.com/home#security/security_pwd'
    },
    eu: {
      label: 'Europe (.eu)',
      imapHost: 'imappro.zoho.eu',
      apiConsoleUrl: 'https://api-console.zoho.eu/',
      appPasswordUrl: 'https://accounts.zoho.eu/home#security/security_pwd'
    },
    in: {
      label: 'India (.in)',
      imapHost: 'imappro.zoho.in',
      apiConsoleUrl: 'https://api-console.zoho.in/',
      appPasswordUrl: 'https://accounts.zoho.in/home#security/security_pwd'
    },
    au: {
      label: 'Australia (.com.au)',
      imapHost: 'imappro.zoho.com.au',
      apiConsoleUrl: 'https://api-console.zoho.com.au/',
      appPasswordUrl: 'https://accounts.zoho.com.au/home#security/security_pwd'
    },
    jp: {
      label: 'Japan (.jp)',
      imapHost: 'imappro.zoho.jp',
      apiConsoleUrl: 'https://api-console.zoho.jp/',
      appPasswordUrl: 'https://accounts.zoho.jp/home#security/security_pwd'
    },
    ca: {
      label: 'Canada (.ca)',
      imapHost: 'imappro.zohocloud.ca',
      apiConsoleUrl: 'https://api-console.zohocloud.ca/',
      appPasswordUrl: 'https://accounts.zohocloud.ca/home#security/security_pwd'
    }
  };

  const AZURE_APP_REG_URL = 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade';
  const AZURE_FREE_URL = 'https://azure.microsoft.com/free/';
  const ENTRA_PORTAL_URL = 'https://entra.microsoft.com/';
  const OUTLOOK_FORWARDING_URL = 'https://outlook.live.com/mail/0/options/mail/forwarding';

  const getZohoPortal = (region) => (
    Object.prototype.hasOwnProperty.call(ZOHO_PORTALS_BY_REGION, region)
      ? ZOHO_PORTALS_BY_REGION[region]
      : ZOHO_PORTALS_BY_REGION.com
  );

  const isSafeHttpUrl = (href) => {
    try {
      const parsed = new URL(String(href || ''));
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  };

  const createExternalLink = (label, href, className) => {
    const anchor = document.createElement('a');
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = String(label || '');
    if (className) anchor.className = className;
    if (isSafeHttpUrl(href)) anchor.href = String(href);
    return anchor;
  };

  const appendGuideStep = (listEl, parts) => {
    if (!listEl) return;
    const li = document.createElement('li');
    (parts || []).forEach((part) => {
      if (typeof part === 'string') {
        li.appendChild(document.createTextNode(part));
        return;
      }
      if (!part) return;
      if (part.href && part.label) {
        if (isSafeHttpUrl(part.href)) {
          li.appendChild(createExternalLink(part.label, part.href, ''));
        } else {
          li.appendChild(document.createTextNode(String(part.label)));
        }
        return;
      }
      if (part.tag === 'strong' || part.tag === 'code') {
        const node = document.createElement(part.tag);
        node.textContent = String(part.text || '');
        li.appendChild(node);
      }
    });
    listEl.appendChild(li);
  };

  const getNonOAuthGuide = (preset, activeMethod, region) => {
    const id = preset?.id || '';
    if (id === 'gmail') {
      return {
        title: 'Where to get your Gmail App Password',
        primaryLink: { label: 'Open Google App Passwords ↗', href: 'https://myaccount.google.com/apppasswords' },
        summary: 'Zero Google Cloud setup and no 7-day token expiry. Read-only IMAP (EXAMINE + BODY.PEEK[]).',
        passwordLabel: '16-character Google App Password:',
        passwordPlaceholder: 'xxxx xxxx xxxx xxxx',
        steps: [
          ['Turn on 2-Step Verification in ', { label: 'Google Account Security', href: 'https://myaccount.google.com/security' }, ' (required before App Passwords appear).'],
          ['Open ', { label: 'Google App Passwords', href: 'https://myaccount.google.com/apppasswords' }, ', name it ', { tag: 'code', text: 'Pushin Mail' }, ', and click ', { tag: 'strong', text: 'Create' }, '.'],
          ['Enter your Gmail address above, paste the 16-character password below, and click ', { tag: 'strong', text: 'Connect Mailbox' }, '.']
        ]
      };
    }
    if (id === 'icloud') {
      return {
        title: 'Where to get your iCloud App-Specific Password',
        primaryLink: { label: 'Open Apple Account ↗', href: 'https://account.apple.com/account/manage' },
        summary: 'Apple provides no third-party IMAP OAuth. Your regular Apple password will not work.',
        passwordLabel: 'Apple App-Specific Password:',
        passwordPlaceholder: 'xxxx-xxxx-xxxx-xxxx',
        steps: [
          ['Sign in at ', { label: 'account.apple.com', href: 'https://account.apple.com/account/manage' }, ' and open ', { tag: 'strong', text: 'Sign-In and Security → App-Specific Passwords' }, '.'],
          ['Click ', { tag: 'strong', text: 'Generate an app-specific password' }, ' and label it ', { tag: 'code', text: 'Pushin Mail' }, '.'],
          ['Enter your ', { tag: 'code', text: '@icloud.com' }, ', ', { tag: 'code', text: '@me.com' }, ', or ', { tag: 'code', text: '@mac.com' }, ' address above and paste the password below.']
        ]
      };
    }
    if (id === 'yahoo') {
      return {
        title: 'Where to get your Yahoo App Password',
        primaryLink: { label: 'Open Yahoo Security ↗', href: 'https://login.yahoo.com/myaccount/security/app-password' },
        summary: 'Yahoo restricts third-party mail OAuth to vetted partners; use a Yahoo App Password.',
        passwordLabel: 'Yahoo App Password:',
        passwordPlaceholder: 'Paste generated Yahoo app password',
        steps: [
          ['Open ', { label: 'Yahoo Account Security', href: 'https://login.yahoo.com/myaccount/security/app-password' }, '.'],
          ['Click ', { tag: 'strong', text: 'Generate app password' }, ', enter ', { tag: 'code', text: 'Pushin Mail' }, ', and copy the generated password.'],
          ['Enter your Yahoo email address above and paste the password below.']
        ]
      };
    }
    if (id === 'aol') {
      return {
        title: 'Where to get your AOL App Password',
        primaryLink: { label: 'Open AOL Security ↗', href: 'https://login.aol.com/myaccount/security/app-password' },
        summary: 'Generate a dedicated AOL App Password for read-only IMAP access.',
        passwordLabel: 'AOL App Password:',
        passwordPlaceholder: 'Paste generated AOL app password',
        steps: [
          ['Open ', { label: 'AOL Account Security', href: 'https://login.aol.com/myaccount/security/app-password' }, '.'],
          ['Click ', { tag: 'strong', text: 'Generate app password' }, ', enter ', { tag: 'code', text: 'Pushin Mail' }, ', and copy the generated password.'],
          ['Enter your AOL email address above and paste the password below.']
        ]
      };
    }
    if (id === 'fastmail') {
      return {
        title: 'Where to get your Fastmail Read-Only API Token',
        primaryLink: { label: 'Open Fastmail API Tokens ↗', href: 'https://app.fastmail.com/settings/security/tokens' },
        summary: 'Recommended zero-registration setup using Fastmail JMAP (read-only).',
        passwordLabel: 'Read-Only JMAP API Token:',
        passwordPlaceholder: 'fmu1-...',
        steps: [
          ['Open ', { label: 'Fastmail Settings → Privacy & Security → Integrations → API tokens', href: 'https://app.fastmail.com/settings/security/tokens' }, '.'],
          ['Click ', { tag: 'strong', text: 'New API token' }, ', choose ', { tag: 'strong', text: 'Custom' }, ', and enable only ', { tag: 'strong', text: 'Mail (read-only)' }, '.'],
          ['Copy the generated ', { tag: 'code', text: 'fmu1-...' }, ' token and paste it below.']
        ]
      };
    }
    if (id === 'zoho') {
      const portal = getZohoPortal(region);
      return {
        title: 'Where to get your Zoho App-Specific Password (' + portal.label + ')',
        primaryLink: { label: 'Open Zoho Security ↗', href: portal.appPasswordUrl },
        summary: 'Make sure Zoho Region matches the data center where your account was created.',
        passwordLabel: 'Zoho Application-Specific Password:',
        passwordPlaceholder: 'Paste Zoho app-specific password',
        steps: [
          ['In Zoho Mail, go to ', { tag: 'strong', text: 'Settings → Mail Accounts → IMAP Access' }, ' and enable IMAP.'],
          ['Confirm the ', { tag: 'strong', text: 'Zoho Region' }, ' dropdown below matches your account (', { tag: 'code', text: portal.imapHost }, ').'],
          ['Open ', { label: 'Zoho Account Security', href: portal.appPasswordUrl }, ' (requires MFA), generate an Application-Specific Password, and paste it below.']
        ]
      };
    }
    if (id === 'proton_bridge') {
      return {
        title: 'Where to get your Proton Mail Bridge Password',
        primaryLink: { label: 'Open Proton Mail Bridge ↗', href: 'https://proton.me/mail/bridge' },
        summary: 'Requires Proton Mail Bridge running on the same self-hosted Node.js/Docker machine.',
        passwordLabel: 'Bridge Password (not Proton login password):',
        passwordPlaceholder: 'Paste Bridge mailbox password',
        steps: [
          ['Install and sign in to ', { label: 'Proton Mail Bridge', href: 'https://proton.me/mail/bridge' }, ' on the same host as this server.'],
          ['Open your mailbox details in Bridge and copy the ', { tag: 'strong', text: 'Bridge Password' }, ' (do not use your main Proton login password).'],
          ['Confirm Server Settings below match Bridge (default ', { tag: 'code', text: '127.0.0.1:1143' }, ').']
        ]
      };
    }
    if (activeMethod?.connectorType === 'jmap') {
      return {
        title: 'Where to get your JMAP server values',
        primaryLink: null,
        summary: 'Works with Stalwart, Cyrus, and any RFC 8620/8621 JMAP server.',
        passwordLabel: 'Read-Only JMAP API Token:',
        passwordPlaceholder: 'Paste JMAP Bearer / API token',
        steps: [
          ['Expand ', { tag: 'strong', text: 'Server Settings' }, ' below and enter your HTTPS ', { tag: 'strong', text: 'JMAP Origin URL' }, ' (for example ', { tag: 'code', text: 'https://mail.example.com' }, ').'],
          ['Generate a read-only Bearer or API token in your mail server settings.'],
          ['Paste the token below and click ', { tag: 'strong', text: 'Connect Mailbox' }, '.']
        ]
      };
    }
    return {
      title: 'Where to get your IMAP values',
      primaryLink: activeMethod?.helpUrl ? { label: 'Open provider setup page ↗', href: activeMethod.helpUrl } : null,
      summary: activeMethod?.note || 'Read-only IMAP EXAMINE + BODY.PEEK[] over TLS.',
      passwordLabel: 'App Password (or IMAP Password):',
      passwordPlaceholder: 'App password or mailbox password',
      steps: [
        ['Enter your full email address in the ', { tag: 'strong', text: 'Email Address' }, ' box above.'],
        ['Use an ', { tag: 'strong', text: 'App Password' }, ' if your provider uses 2FA (otherwise your IMAP password), and paste it below.'],
        ['Expand ', { tag: 'strong', text: 'Server Settings' }, ' below to verify IMAP host, port (usually ', { tag: 'code', text: '993' }, '), and TLS.']
      ]
    };
  };

  const getOAuthGuide = (providerId, authMode, origin, redirectUri, region, appSource) => {
    if (providerId === 'outlook' && authMode === 'oauth_device_code') {
      const hasBuiltIn = appSource === 'builtin';
      return {
        title: hasBuiltIn
          ? 'Microsoft OAuth App (Built-in ready — optional override)'
          : 'One-time setup: Azure App Registration (requires Entra ID directory)',
        why: hasBuiltIn
          ? 'Device Code sign-in is ready out of the box using the built-in Pushin Mail public Client ID (no Azure account needed). Personal accounts may see an "Unverified" consent screen until Publisher Verification is enabled. Admins and organizations can optionally save their own Azure Client ID below to override.'
          : 'Microsoft retired Outlook/Hotmail IMAP App Passwords in Sept 2024 and deprecated creating App Registrations outside a Microsoft Entra ID directory. Personal @hotmail.com / @outlook.com accounts without an existing directory need an Azure signup ($0 for Entra ID App Registrations; credit/debit card required for verification) — or skip Azure completely by using Outlook.com Email Forwarding.',
        portalLink: { label: 'Open Azure App Registrations ↗', href: AZURE_APP_REG_URL },
        extraLinks: [
          { label: 'Outlook.com Forwarding Settings ↗', href: OUTLOOK_FORWARDING_URL },
          { label: 'Sign up for Azure Free ↗', href: AZURE_FREE_URL },
          { label: 'Microsoft Entra (Work/School) ↗', href: ENTRA_PORTAL_URL }
        ],
        envIdVar: 'MS_GRAPH_OAUTH_CLIENT_ID',
        envSecretVar: '',
        envTenantVar: 'MS_GRAPH_OAUTH_TENANT_ID',
        showRedirectUri: false,
        showHomepageUrl: false,
        showSecretField: false,
        showTenantField: true,
        secretRequired: false,
        clientIdLabel: 'Application (client) ID:',
        clientIdPlaceholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        secretLabel: '',
        secretPlaceholder: '',
        tenantLabel: 'Directory (tenant) ID (optional — single-tenant work/school apps):',
        tenantPlaceholder: 'Leave blank for common, or paste org tenant GUID / domain',
        altMode: '',
        altModeLabel: '',
        steps: [
          ['Open ', { label: 'Azure App Registrations', href: AZURE_APP_REG_URL }, ' (or ', { label: 'Microsoft Entra', href: ENTRA_PORTAL_URL }, '). If ', { tag: 'strong', text: '+ New registration' }, ' says creating apps outside a directory has been deprecated, switch to an existing org/school directory via the top-right ', { tag: 'strong', text: 'Directories + subscriptions' }, ' icon, or ', { label: 'sign up for Azure Free', href: AZURE_FREE_URL }, ' (Entra ID App Registrations are $0, card required for identity verification) — or skip Azure and use ', { label: 'Outlook.com Forwarding', href: OUTLOOK_FORWARDING_URL }, '.'],
          ['Inside your directory, click ', { tag: 'strong', text: '+ New registration' }, '. Name it ', { tag: 'code', text: 'Pushin Mail' }, ', select ', { tag: 'strong', text: 'Accounts in any organizational directory and personal Microsoft accounts' }, ' (or ', { tag: 'strong', text: 'Accounts in this organizational directory only' }, ' for a single-tenant work/school app), and leave Redirect URI blank.'],
          ['On the app ', { tag: 'strong', text: 'Overview' }, ' page, copy the ', { tag: 'strong', text: 'Application (client) ID' }, ' (a GUID like ', { tag: 'code', text: 'xxxxxxxx-xxxx-...' }, '). For a single-tenant work/school app, also copy the ', { tag: 'strong', text: 'Directory (tenant) ID' }, ' and paste it below (leave blank for personal or multi-tenant apps).'],
          ['Open ', { tag: 'strong', text: 'Authentication → Advanced settings → Allow public client flows' }, ', set ', { tag: 'strong', text: 'Enable the following mobile and desktop flows' }, ' to ', { tag: 'strong', text: 'Yes' }, ', and click ', { tag: 'strong', text: 'Save' }, '.'],
          ['Open ', { tag: 'strong', text: 'API permissions → Add a permission → Microsoft Graph → Delegated permissions' }, ' and add ', { tag: 'code', text: 'Mail.Read' }, ' and ', { tag: 'code', text: 'offline_access' }, '.'],
          ['Paste the ', { tag: 'strong', text: 'Application (client) ID' }, ' (and optional ', { tag: 'strong', text: 'Directory (tenant) ID' }, ') below, click ', { tag: 'strong', text: 'Save OAuth App' }, ', then click ', { tag: 'strong', text: 'Sign in with Microsoft' }, '.']
        ]
      };
    }
    if (providerId === 'outlook' && authMode === 'oauth_pkce') {
      const hasBuiltInDevice = appSource === 'builtin';
      return {
        title: 'One-time setup: Azure App Registration (Redirect / PKCE)',
        why: hasBuiltInDevice
          ? 'OAuth Redirect (PKCE) on your own domain requires your own Azure App Registration with the Redirect URI for this server (the built-in Microsoft OAuth app only supports Device Code and Companion sign-in). Switch to Device Code for zero-Azure sign-in, or register your own app inside a Microsoft Entra ID directory.'
          : 'Use OAuth Redirect (PKCE) when your organization blocks Device Code flow. Registering an app requires a Microsoft Entra ID directory (an existing org/school directory or Azure signup with card verification). Personal accounts wanting zero Azure setup can use Outlook.com Email Forwarding instead.',
        portalLink: { label: 'Open Azure App Registrations ↗', href: AZURE_APP_REG_URL },
        extraLinks: [
          { label: 'Outlook.com Forwarding Settings ↗', href: OUTLOOK_FORWARDING_URL },
          { label: 'Sign up for Azure Free ↗', href: AZURE_FREE_URL },
          { label: 'Microsoft Entra (Work/School) ↗', href: ENTRA_PORTAL_URL }
        ],
        envIdVar: 'MS_GRAPH_OAUTH_CLIENT_ID',
        envSecretVar: 'MS_GRAPH_OAUTH_CLIENT_SECRET',
        envTenantVar: 'MS_GRAPH_OAUTH_TENANT_ID',
        showRedirectUri: true,
        showHomepageUrl: false,
        showSecretField: true,
        showTenantField: true,
        secretRequired: false,
        clientIdLabel: 'Application (client) ID:',
        clientIdPlaceholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
        secretLabel: 'Client Secret Value (Web apps; omit only for Mobile/Desktop public clients):',
        secretPlaceholder: 'Paste secret Value (not Secret ID)',
        tenantLabel: 'Directory (tenant) ID (optional — single-tenant work/school apps):',
        tenantPlaceholder: 'Leave blank for common, or paste org tenant GUID / domain',
        altMode: 'oauth_device_code',
        altModeLabel: hasBuiltInDevice ? 'Switch to Device Code (Built-in — No Setup)' : 'Switch to Device Code (Simpler)',
        steps: [
          ['Open ', { label: 'Azure App Registrations', href: AZURE_APP_REG_URL }, ' inside a Microsoft Entra ID directory (if ', { tag: 'strong', text: '+ New registration' }, ' says creating apps outside a directory is deprecated, switch via the top-right ', { tag: 'strong', text: 'Directories + subscriptions' }, ' icon, ', { label: 'sign up for Azure Free', href: AZURE_FREE_URL }, ', or skip Azure with ', { label: 'Outlook.com Forwarding', href: OUTLOOK_FORWARDING_URL }, '), then click ', { tag: 'strong', text: '+ New registration' }, ' and select ', { tag: 'strong', text: 'Accounts in any organizational directory and personal Microsoft accounts' }, ' (or ', { tag: 'strong', text: 'Accounts in this organizational directory only' }, ' for a single-tenant work/school app).'],
          ['Under ', { tag: 'strong', text: 'Redirect URI' }, ', choose ', { tag: 'strong', text: 'Web' }, ' (or ', { tag: 'strong', text: 'Mobile and desktop applications' }, ' for a public client) and paste the Redirect URI shown below: ', { tag: 'code', text: redirectUri || '' }, '.'],
          ['For ', { tag: 'strong', text: 'Web' }, ' apps, open ', { tag: 'strong', text: 'Certificates & secrets → Client secrets → + New client secret' }, ' and copy the secret ', { tag: 'strong', text: 'Value' }, ' (not the Secret ID). Omit only for Mobile/Desktop public clients.'],
          ['Open ', { tag: 'strong', text: 'API permissions → Add a permission → Microsoft Graph → Delegated permissions' }, ' and add ', { tag: 'code', text: 'Mail.Read' }, ' and ', { tag: 'code', text: 'offline_access' }, '.'],
          ['Copy the ', { tag: 'strong', text: 'Application (client) ID' }, ' from ', { tag: 'strong', text: 'Overview' }, ' (plus ', { tag: 'strong', text: 'Directory (tenant) ID' }, ' if single-tenant), paste them (and the secret Value if Web) below, and click ', { tag: 'strong', text: 'Save OAuth App' }, '. Saving a Client ID and Directory (tenant) ID with a blank secret also applies to Device Code and Companion sign-in (', { tag: 'code', text: 'connect-outlook' }, ').']
        ]
      };
    }
    if (providerId === 'gmail') {
      return {
        title: 'One-time setup: Google Cloud OAuth Client',
        why: 'Google Cloud OAuth requires your own Client ID and Client Secret, and Testing mode expires refresh tokens every 7 days. For personal Gmail, App Password is faster and never expires.',
        portalLink: { label: 'Open Google Cloud Credentials ↗', href: 'https://console.cloud.google.com/apis/credentials' },
        extraLinks: [
          { label: 'Enable Gmail API ↗', href: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com' },
          { label: 'OAuth Consent Screen ↗', href: 'https://console.cloud.google.com/apis/credentials/consent' }
        ],
        envIdVar: 'GMAIL_OAUTH_CLIENT_ID',
        envSecretVar: 'GMAIL_OAUTH_CLIENT_SECRET',
        envTenantVar: '',
        showRedirectUri: true,
        showHomepageUrl: false,
        showSecretField: true,
        showTenantField: false,
        secretRequired: true,
        clientIdLabel: 'Client ID:',
        clientIdPlaceholder: '1234567890-xxx.apps.googleusercontent.com',
        secretLabel: 'Client Secret (required for Google Web OAuth):',
        secretPlaceholder: 'GOCSPX-...',
        altMode: 'app_password',
        altModeLabel: 'Switch to App Password (Recommended)',
        steps: [
          ['Open ', { label: 'Enable Gmail API', href: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com' }, ' in Google Cloud and click ', { tag: 'strong', text: 'Enable' }, '.'],
          ['Open the ', { label: 'OAuth Consent Screen', href: 'https://console.cloud.google.com/apis/credentials/consent' }, ', add scope ', { tag: 'code', text: 'https://www.googleapis.com/auth/gmail.readonly' }, ', and add your email under ', { tag: 'strong', text: 'Test users' }, ' (Google Workspace orgs can pick ', { tag: 'strong', text: 'Internal' }, ' to avoid the 7-day Testing-mode expiry).'],
          ['Open ', { label: 'Credentials', href: 'https://console.cloud.google.com/apis/credentials' }, ' → ', { tag: 'strong', text: 'Create Credentials → OAuth client ID → Web application' }, '.'],
          ['Under ', { tag: 'strong', text: 'Authorized redirect URIs' }, ', add the Redirect URI copied below.'],
          ['Copy both the ', { tag: 'strong', text: 'Client ID' }, ' and ', { tag: 'strong', text: 'Client Secret' }, ' (', { tag: 'code', text: 'GOCSPX-...' }, '), paste them below, and click ', { tag: 'strong', text: 'Save OAuth App' }, '. If your Workspace blocks OAuth and App Passwords, open the ', { tag: 'strong', text: 'Forwarding Webhook' }, ' tab → ', { tag: 'strong', text: 'Google Apps Script' }, '.']
        ]
      };
    }
    if (providerId === 'zoho') {
      const portal = getZohoPortal(region);
      return {
        title: 'One-time setup: Zoho API Console (' + portal.label + ')',
        why: 'Zoho Mail REST uses regional data centers and requires a Server-based Application Client ID and Client Secret matching your account region.',
        portalLink: { label: 'Open Zoho API Console (' + portal.label + ') ↗', href: portal.apiConsoleUrl },
        extraLinks: [],
        envIdVar: 'ZOHO_OAUTH_CLIENT_ID',
        envSecretVar: 'ZOHO_OAUTH_CLIENT_SECRET',
        envTenantVar: '',
        showRedirectUri: true,
        showHomepageUrl: true,
        showSecretField: true,
        showTenantField: false,
        secretRequired: true,
        clientIdLabel: 'Zoho Client ID:',
        clientIdPlaceholder: '1000.XXXXXXXXXXXX',
        secretLabel: 'Zoho Client Secret (required):',
        secretPlaceholder: 'Paste Zoho Client Secret',
        altMode: 'app_password',
        altModeLabel: 'Switch to App Password (Simpler)',
        steps: [
          ['Confirm the ', { tag: 'strong', text: 'Zoho Region' }, ' dropdown above matches your account (', { tag: 'code', text: portal.label }, ').'],
          ['Open ', { label: 'Zoho API Console', href: portal.apiConsoleUrl }, ', click ', { tag: 'strong', text: 'Add Client' }, ', and choose ', { tag: 'strong', text: 'Server-based Applications' }, '.'],
          ['Enter the ', { tag: 'strong', text: 'Homepage URL' }, ' (', { tag: 'code', text: origin || '' }, ') and ', { tag: 'strong', text: 'Authorized Redirect URI' }, ' shown below.'],
          ['Copy both the ', { tag: 'strong', text: 'Client ID' }, ' and ', { tag: 'strong', text: 'Client Secret' }, ', paste them below, and click ', { tag: 'strong', text: 'Save OAuth App' }, '.']
        ]
      };
    }
    if (providerId === 'fastmail') {
      return {
        title: 'Fastmail Web OAuth Notice',
        why: 'Fastmail does not offer self-serve web OAuth Client ID creation yet. Use a Read-Only API Token instead — it takes under a minute. Fastmail OAuth has no read-only option, so it grants full access to your mailbox.',
        portalLink: { label: 'Fastmail Developer Docs ↗', href: 'https://www.fastmail.com/for-developers/' },
        extraLinks: [
          { label: 'Create Read-Only API Token ↗', href: 'https://app.fastmail.com/settings/security/tokens' }
        ],
        envIdVar: 'FASTMAIL_OAUTH_CLIENT_ID',
        envSecretVar: 'FASTMAIL_OAUTH_CLIENT_SECRET',
        envTenantVar: '',
        showRedirectUri: true,
        showHomepageUrl: false,
        showSecretField: true,
        showTenantField: false,
        secretRequired: false,
        clientIdLabel: 'Fastmail OAuth Client ID:',
        clientIdPlaceholder: 'Registered Fastmail Client ID',
        secretLabel: 'Fastmail OAuth Client Secret (optional):',
        secretPlaceholder: 'Optional client secret',
        altMode: 'jmap_token',
        altModeLabel: 'Switch to Read-Only API Token (Recommended)',
        steps: [
          ['For personal use, click ', { tag: 'strong', text: 'Switch to Read-Only API Token (Recommended)' }, ' below instead of registering an OAuth app.'],
          ['If you have a Fastmail-issued OAuth client registration, configure the Redirect URI shown below and save your Client ID here.']
        ]
      };
    }
    return {
      title: 'One-time setup: OAuth App Credentials',
      why: 'Save an OAuth Client ID before starting sign-in.',
      portalLink: null,
      extraLinks: [],
      envIdVar: '',
      envSecretVar: '',
      envTenantVar: '',
      showRedirectUri: true,
      showHomepageUrl: false,
      showSecretField: true,
      showTenantField: false,
      secretRequired: false,
      clientIdLabel: 'Client ID:',
      clientIdPlaceholder: 'OAuth Client ID',
      secretLabel: 'Client Secret (optional):',
      secretPlaceholder: 'OAuth Client Secret',
      altMode: '',
      altModeLabel: '',
      steps: [
        ['Register an OAuth application with the provider and add the Redirect URI below.'],
        ['Paste the Client ID (and Client Secret if required) below and click ', { tag: 'strong', text: 'Save OAuth App' }, '.']
      ]
    };
  };
`;
