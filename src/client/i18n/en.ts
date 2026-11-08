/**
 * English, and the **type** every other locale is declared against.
 *
 * ── Flat keys, on purpose ───────────────────────────────────────────────────
 *
 * Dotted string keys rather than nested objects, because `keyof typeof en` is then exactly
 * the set of valid keys — so `fa.ts` declared as `const fa: Dict` makes a missing or
 * misspelled Persian key a **compile error** rather than a runtime fallback, with no
 * recursive key-path type to maintain. Lookup is one property access.
 *
 * ── `{name}` placeholders are always machine values ─────────────────────────
 *
 * Every placeholder below is filled with something the panel computed: a count, a path, an
 * identifier, a timestamp. `t()` wraps each one in `<bdi>` itself, which is why it returns
 * a `ReactNode` and not a string — see `i18n/index.tsx`. A Latin value inside a Persian
 * sentence reorders visually without isolation, because the neutral characters at its edges
 * (`/` `.` `-` `:` `(`) resolve to the *paragraph's* direction rather than the run's, and
 * that reads as data corruption rather than as a layout bug.
 */
export const en = {
  // ── Chrome ───────────────────────────────────────────────────────────────
  'app.name': 'Control Panel',
  'app.signOut': 'Sign out',
  'app.signedInAs': 'Signed in as {username}',
  'app.buildId': 'Build {id}',
  'nav.projects': 'Projects',
  'nav.overview': 'Overview',
  'nav.sessions': 'Sessions',
  'nav.security': 'Security',
  'nav.secrets': 'Secrets',
  'nav.audit': 'Audit log',
  'nav.skipToContent': 'Skip to content',

  // ── Generic ──────────────────────────────────────────────────────────────
  'common.cancel': 'Cancel',
  'common.confirm': 'Confirm',
  'common.close': 'Close',
  'common.copy': 'Copy',
  'common.copied': 'Copied',
  'common.loading': 'Loading…',
  'common.retry': 'Try again',
  'common.refresh': 'Refresh',
  'common.none': 'None',
  'common.never': 'Never',
  'common.unknown': 'Unknown',
  'common.yes': 'Yes',
  'common.no': 'No',
  'common.set': 'Set',
  'common.notSet': 'Not set',
  'common.characters': '{count} characters',
  'common.language': 'Language',
  // ── The table primitive ──────────────────────────────────────────────────
  // The expander's two states are words for a screen reader; the chevron is the sighted half.
  'table.expand': 'Show detail',
  'table.collapse': 'Hide detail',
  'table.more': '{count} more',
  // The exact instant, in a `title` on every timestamp. Both halves are machine values: the
  // local time with its UTC offset, and the same instant in UTC — which is what a Railway log
  // line is in, and therefore what makes a value on this screen usable as evidence.
  'time.exact': 'Exactly {local} — {utc} UTC',
  'common.english': 'English',
  'common.persian': 'فارسی',

  // ── Login ────────────────────────────────────────────────────────────────
  'login.title': 'Sign in',
  'login.username': 'Username',
  'login.password': 'Password',
  'login.submit': 'Continue',
  'login.working': 'Checking…',
  'login.slowWarning':
    'This can take up to thirty seconds. The delay grows with each failed attempt and is deliberate — it is what replaces locking the account.',
  'login.inProgress':
    'An attempt is already in progress. Only one runs at a time; wait for it to finish.',
  'login.failed': 'Those credentials were not accepted.',
  'login.rateLimited': 'Too many requests. Try again in {seconds} seconds.',

  'totp.title': 'Second factor',
  'totp.explain':
    'Enter the six-digit code from your authenticator. A recovery code goes in the same field.',
  'totp.code': 'Code',
  'totp.submit': 'Verify',
  'totp.failed': 'That code was not accepted.',
  'totp.expiresIn': 'This step expires in {time}.',
  'totp.expired':
    'The sign-in window closed after five minutes. Start again from the password screen.',
  'totp.usedRecoveryCode': 'A recovery code was used. {count} remain.',

  'enroll.title': 'Set up two-factor authentication',
  'enroll.explain':
    'Two-factor authentication is mandatory. Add this secret to an authenticator app, then enter the code it shows.',
  'enroll.secret': 'Secret',
  'enroll.uri': 'Or open this URI in your authenticator',
  'enroll.noQr':
    'The panel does not render a QR code: the image would have to be built from the secret, and there is nothing a camera can do that typing cannot.',
  'enroll.verify': 'Confirm the code',

  'recovery.title': 'Recovery codes',
  'recovery.explain':
    'Each code works once, in place of an authenticator code. This is the only time they are shown — the panel keeps only their hashes and cannot show them again.',
  'recovery.acknowledge': 'I have saved these codes',
  'recovery.remaining': '{count} unused recovery codes',
  'recovery.done': 'Continue',

  // ── Step-up ──────────────────────────────────────────────────────────────
  'stepup.title': 'Confirm it is you',
  'stepup.explain':
    'This action needs your password and a fresh authenticator code. The confirmation lasts five minutes on this session only.',
  'stepup.submit': 'Confirm',
  'stepup.active': 'Confirmed until {time}',
  'stepup.failed': 'That password or code was not accepted.',

  // ── Sessions ─────────────────────────────────────────────────────────────
  'sessions.title': 'Sessions',
  'sessions.explain':
    'Every session that can reach this panel. Revoking one takes effect on its next request — the panel keeps sessions on the server precisely so that revocation has no window.',
  'sessions.current': 'This device',
  'sessions.created': 'Started',
  'sessions.lastSeen': 'Last seen',
  'sessions.expires': 'Idle expiry',
  'sessions.absolute': 'Hard expiry',
  'sessions.level': 'Level',
  'sessions.levelPre': 'Password only',
  'sessions.levelFull': 'Both factors',
  'sessions.userAgent': 'Client',
  // The connecting word is translated and the two names are not: a browser is called Chrome in
  // Persian too, and both values come from a closed set — see `lib/user-agent.ts`.
  'sessions.clientSummary': '{browser} on {platform}',
  'sessions.clientRaw': 'The client string, exactly as received',
  'sessions.revoke': 'Revoke',
  'sessions.revokeOthers': 'Revoke all other sessions',
  'sessions.revoked': '{count} sessions revoked',
  'sessions.noIpNote':
    'No address column, deliberately: nothing in this panel decides anything from a client address, so it is not kept as something to act on.',

  // ── Security ─────────────────────────────────────────────────────────────
  'security.title': 'Security',
  'security.password.title': 'Change password',
  'security.password.new': 'New password',
  'security.password.repeat': 'Repeat it',
  'security.password.mismatch': 'The two entries do not match.',
  'security.password.consequence':
    'Every other session is revoked immediately. The only reason to change a password is that it may have leaked, and rotating one device would leave whoever you are worried about signed in.',
  'security.password.submit': 'Change password',
  'security.password.done': 'Password changed. {count} other sessions were revoked.',

  'security.recovery.title': 'Regenerate recovery codes',
  'security.recovery.consequence':
    'The ten existing codes stop working at once. The new ten are shown one time and never again.',
  'security.recovery.submit': 'Regenerate',

  'security.2fa.title': 'Disable two-factor authentication',
  'security.2fa.consequence':
    'Your password becomes the only thing between this panel and anyone who has found its address. The recovery codes are destroyed with it. There is no reason to do this except to move to a new authenticator, and re-enrolling does that without turning it off.',
  'security.2fa.submit': 'Disable two-factor',
  'security.2fa.done': 'Two-factor authentication is off. Enrol again from the sign-in screen.',

  'security.basePath.title': 'Regenerate the secret address',
  'security.basePath.consequence':
    'The address you are using now stops working. The panel has to be restarted for the new one to take effect, and until you open the new address there is no way back in — the panel cannot show it to you again from a page it no longer serves.',
  'security.basePath.submit': 'Regenerate the address',
  'security.basePath.typeToConfirm': 'Type {word} to confirm',
  'security.basePath.newValue': 'The new address',
  'security.basePath.saveIt':
    'Save this now, before restarting. It is also written to config/instance.json on the volume.',
  'security.basePath.restart': 'Restart the panel, then open the new address.',
  'security.basePath.envPinned':
    'PANEL_BASE_PATH is set in the environment, which wins on every boot. Change it there instead.',

  // ── Secrets ──────────────────────────────────────────────────────────────
  'secrets.title': 'Secrets',
  'secrets.explain':
    'Stored encrypted, and shown as set or unset with a length. Never a masked value: the last four characters of a nine-digit identifier are most of it.',
  'secrets.scope': 'Scope',
  'secrets.name': 'Name',
  'secrets.updated': 'Updated',
  'secrets.reveal': 'Reveal',
  'secrets.hide': 'Hide',
  'secrets.revealed': 'Hidden again in {seconds} seconds.',
  'secrets.revealWarning':
    'Revealing writes an audit row. The value leaves the page when it is hidden again.',
  'secrets.clipboardWarning':
    'The clipboard outlives this page and is readable by anything that can paste.',
  'secrets.set': 'Set a value',
  'secrets.value': 'Value',
  'secrets.save': 'Save',
  'secrets.saved': 'Saved.',
  'secrets.empty': 'No secrets are stored yet.',

  // ── Projects ─────────────────────────────────────────────────────────────
  'projects.title': 'Projects',
  'projects.explain':
    'A project is a workspace with its own identity and its own credentials. The name is a label: the identifier underneath it never changes, so renaming cannot move a folder or invalidate anything stored for it.',
  'projects.caption': 'Projects with their identifiers, dates and settings state',
  'projects.empty': 'No projects yet. Create the first one.',
  'projects.colSlug': 'Name',
  'projects.colUuid': 'Identifier',
  'projects.colCreated': 'Created',
  'projects.colSettings': 'Settings',
  'projects.isolated': 'Isolated',
  'projects.shared': 'Shared',
  'projects.slugLabel': 'Name',
  'projects.slugHint':
    'Two to forty letters, digits or hyphens. This is the label, not the address.',
  'projects.isolatedLabel': 'Keep this project’s settings separate',
  'projects.isolatedHint':
    'Isolated means the project gets its own settings rather than the shared default.',
  'projects.create': 'Create a project',
  'projects.open': 'Open',
  'projects.rename': 'Rename',
  'projects.save': 'Save',
  'projects.delete': 'Delete',
  'projects.deleteTitle': 'Delete {slug}?',
  'projects.deleteWarn':
    'This destroys the project directory on the volume: its workspace, its Claude home and every credential stored for it. It cannot be undone.',
  'projects.deleteConfirm': 'Delete permanently',
  'projects.created': 'Created {slug}.',
  'projects.createdAdjusted':
    'The name {requested} was taken, so the project was created as {slug}.',
  'projects.slugSaved': 'Renamed to {slug}.',
  'projects.slugAdjusted': '{requested} was taken, so the project is now called {slug}.',
  'projects.settingsSaved': 'Saved.',
  'projects.deleted': 'Deleted {slug}.',

  // ── One project ──────────────────────────────────────────────────────────
  'project.notFound': 'No project has that identifier.',
  'project.tabs': 'Project sections',
  'project.tabSummary': 'Summary',
  'project.tabFiles': 'Files',
  'project.tabPortability': 'Portability',
  'project.tabTelegram': 'Telegram — {milestone}',
  'project.tabSettings': 'Settings and credentials — {milestone}',
  'project.tabImport': 'Import — {milestone}',
  'project.tabTerminal': 'Terminal — {milestone}',
  'project.tabSoon': 'Not built yet. The milestone on this tab will add it.',
  'project.summary': 'Project summary',
  'project.fieldUpdated': 'Last changed',
  'project.slugIsLabel':
    'The name is a label. This identifier is the address of the project, and a rename leaves it alone.',

  // ── The file browser (M2.3) ─────────────────────────────────────────────
  'files.caption': 'Files with their kind, size and modification time',
  'files.colName': 'Name',
  'files.colKind': 'Kind',
  'files.colSize': 'Size',
  'files.colModified': 'Modified',
  'files.kindDir': 'Directory',
  'files.kindFile': 'File',
  'files.kindLink': 'Symlink',
  'files.kindOther': 'Other',
  'files.empty': 'This folder is empty.',
  'files.root': 'Workspace',
  'files.up': 'Up one folder',
  'files.loadMore': 'Load more',
  'files.refresh': 'Refresh',
  'files.newFolder': 'New folder',
  'files.newFolderTitle': 'New folder',
  'files.newFile': 'New file',
  'files.newFileTitle': 'New file',
  'files.nameField': 'Name',
  'files.create': 'Create',
  'files.upload': 'Upload files',
  'files.uploadHint':
    'Files are uploaded in chunks, two at a time, into the folder you are looking at. Each row shows that file’s own progress, and the name it arrives with is the name it is saved under.',
  'files.statusWaiting': 'Waiting',
  'files.statusUploading': 'Uploading',
  'files.statusDone': 'Done',
  'files.statusFailed': 'Failed',
  'files.uploadList': 'Uploads in this batch',
  'files.uploadProgress': 'Upload progress',
  'files.uploadBytes': '{sent} of {total}',
  'files.uploadRetry': 'Try this file again',
  'files.phasePreparing': 'Preparing',
  'files.phaseWaiting': 'Waiting for the server',
  'files.phaseRetrying': 'Retrying',
  'files.phaseStalled': 'Stalled — no data is moving',
  'files.phaseFinalizing': 'Finishing',
  'files.uploadStalled':
    'The upload stopped sending data. Trying this file again resumes from the last point the server confirmed — not from the beginning.',
  'files.uploadNoReply':
    'The server did not answer in time and could not tell the panel how far this file got. Whether its last bytes were saved is not confirmed — look in the folder before trying again.',
  'files.uploadRecoveryUnknown':
    'The panel could not prove whether this file was saved. Look in the folder before trying again.',
  'files.uploadRedirected':
    'The server answered from an unexpected address, so the answer was refused. Whether any of these bytes were written is not confirmed — look in the folder before trying again.',
  'files.uploadInconsistent':
    'The server reported progress this upload never sent, so it stopped rather than write the wrong bytes.',
  'files.uploadBadResponse':
    'The server answered with something this panel cannot read, so the answer was refused.',
  'files.uploadRefused': 'The server refused this upload, and nothing more was sent.',
  'files.download': 'Download',
  'files.rename': 'Rename',
  'files.renameTitle': 'Rename {name}',
  'files.delete': 'Delete',
  'files.deleteTitle': 'Delete {name}?',
  'files.deleteWarn':
    'This removes the entry from the workspace. A folder can only be removed while it is empty, and nothing here can be undone.',
  'files.deleted': 'Deleted {name}.',
  'files.created': 'Created {name}.',
  'files.renamed': 'Renamed to {name}.',
  'files.uploaded': '{count} uploaded',
  'files.symlinkNote':
    'A symbolic link, listed only so it stays visible. The panel never opens, follows, renames or removes it — delete it from Claude or a terminal.',
  'files.save': 'Save',
  'files.saved': 'Saved {name}.',
  'files.unsaved': 'Unsaved changes',
  'files.reload': 'Reload from disk',
  'files.conflict':
    'This file changed on disk after it was opened, so nothing was written. Both versions are below, side by side: read them, then choose which one the file should keep.',
  'files.conflictMine': 'Your version (not saved)',
  'files.conflictDisk': 'Version on disk now',
  'files.conflictUseDisk': 'Use the disk version',
  'files.conflictOverwrite': 'Save mine over the disk version',
  'files.conflictBack': 'Back to editing',
  'files.conflictGone':
    'This file was deleted on disk while you were editing; your text is still in the editor.',
  'files.conflictUnreadable':
    'The version on disk can no longer be shown in the editor, so there is nothing to compare against — it is binary, too large, or it could not be read. Download it to see what you would be overwriting.',
  'files.leaveTitle': 'Leave without saving?',
  'files.leaveWarn': 'The editor has changes that were not saved. Leaving discards them.',
  'files.leaveConfirm': 'Discard and continue',
  'files.editorLabel': 'The file open in the editor',
  'files.listLabel': 'The folder being browsed',

  // ── File errors, keyed by the server's closed codes ──────────────────────
  'error.invalidPath':
    'That name or path is not allowed: no separators, no control characters, no leading or trailing spaces, and no trailing dot.',
  'error.invalidText': 'That text could not be decoded as text.',
  'error.symlinkRefused': 'A symbolic link is in the path. The panel does not follow links out of the workspace.',
  'error.pathRefused':
    'That path resolves outside the workspace, or is a second name for a file that also lives elsewhere on disk, so the panel will not serve it.',
  'error.notAFile': 'That is not a file.',
  'error.notADirectory': 'That is not a folder.',
  'error.exists': 'Something with that name already exists.',
  'error.notEmpty': 'That folder is not empty. Nothing here removes a folder that still has contents.',
  'error.unsupportedKind': 'That entry is not a regular file, so it cannot be edited or written over.',
  'error.binary': 'That file contains bytes that are not text. It can be downloaded, not edited here.',
  'error.tooLargeForEditor':
    'That file is larger than the editor allows. It can be downloaded, not opened.',
  'error.preconditionRequired': 'That save carried no version of the file. Reload it and try again.',
  'error.staleVersion': 'That file changed since it was opened, so nothing was written.',
  'error.ioFailed': 'The storage refused the operation. The volume may be full or read-only.',

  // ── Export records — the metadata list (M2.4) ────────────────────────────
  // The screen lists the metadata records the panel has in its list table. A record
  // is bookkeeping, not a backup: no backup file exists because of it, no backup is
  // verified through it, and portable backup creation, download, import and restore
  // are not available yet. Every string below keeps saying so, and "recorded" is
  // never a verification claim.
  'exports.title': 'Export records (metadata only)',
  'exports.unavailable': 'Portable backup creation, download and import are not available yet.',
  'exports.explain':
    'These rows are metadata records that exist because the panel has listed exports. A record is bookkeeping: it does not mean a backup file exists or was verified. Portable backup creation, download, import and restore are not available yet.',
  'exports.scope': 'Records are kept for this whole installation — every project, not just this one.',
  'exports.liveView': 'Live metadata view — refresh to re-read the newest records from the server.',
  'exports.empty': 'No export records are recorded yet.',
  'exports.end': 'All recorded export records are listed.',
  'exports.loadMore': 'Load more',
  'exports.refresh': 'Refresh',
  'exports.retry': 'Retry',
  'exports.colWhen': 'Recorded at',
  'exports.colRecord': 'Record',
  'exports.colSize': 'Size',
  'exports.colState': 'State',
  'exports.colFingerprint': 'Fingerprint',
  'exports.stateRecorded': 'recorded (metadata)',
  'exports.sizeNotRecorded': 'not recorded',
  'exports.fingerprintSummary':
    'Stored fingerprint metadata, if present. Its presence does not prove a verified backup or a file that exists. The whole value is in the row’s detail.',
  'exports.fingerprintFull': 'Full metadata value',
  'exports.fingerprintNone': 'none recorded',
  'exports.errorLoad': 'Export records could not be loaded.',
  'exports.errorMore': 'The next page of export records could not be loaded.',
  'exports.errorContract': 'The server sent an inconsistent page — a load-more cursor is missing — so this list cannot be trusted. Retry, and report it if it repeats.',
  'exports.a11yRecords': 'Export records (metadata only) — a live server view, not a backup',

  // ── The command palette ──────────────────────────────────────────────────
  'palette.title': 'Command palette',
  'palette.placeholder': 'Type to find a command or a project',
  'palette.hint': 'Arrow keys move, Enter runs, Escape closes.',
  'palette.noMatch': 'Nothing matches.',
  'palette.openProject': 'Open {slug}',
  'palette.createProject': 'Create a project',
  'palette.goToAudit': 'Go to the audit log',
  'palette.switchLocale': 'Switch to {language}',

  'telegram.title': 'Telegram notifications',
  'telegram.configured': 'Configured',
  'telegram.notConfigured': 'Not configured',
  'telegram.botToken': 'Bot token',
  'telegram.chatId': 'Chat id',
  'telegram.queue': 'Queue',
  'telegram.queueCounts':
    '{pending} waiting, {sending} in flight, {sent} sent, {abandoned} abandoned',
  'telegram.lastSuccess': 'Last delivered',
  'telegram.lastFailure': 'Last failure',
  'telegram.dropped': '{count} events refused because the queue was full',
  'telegram.test': 'Send a test message',
  'telegram.testQueued': 'Queued as {id}. Delivery is never synchronous.',
  'telegram.healthy': 'Delivering',
  'telegram.stale': 'Nothing has been delivered for {age}',
  'telegram.neverDelivered': 'Nothing has ever been delivered',
  'telegram.moreInM25': 'Configuring the bot is M2.5. This screen reports and tests only.',

  // ── Audit ────────────────────────────────────────────────────────────────
  'audit.title': 'Audit log',
  'audit.explain':
    'Append-only, and hash-chained under a key derived from the master key. There is no route that writes to it and there never will be.',
  'audit.when': 'When',
  'audit.event': 'Event',
  'audit.outcome': 'Outcome',
  'audit.client': 'Client',
  'audit.meta': 'Detail',
  'audit.metaRaw': 'The metadata, exactly as stored',
  'audit.filter': 'Event',
  'audit.filterAll': 'All events',
  'audit.more': 'Load older',
  'audit.end': 'That is the whole log.',
  'audit.verify': 'Verify the chain',
  'audit.verifyOk': 'The chain verifies over {count} rows.',
  'audit.verifyBroken': 'The chain does not verify. First break at row {id}: {reason}.',
  'audit.verifyHint':
    'A break at the oldest surviving row is far more likely a changed PANEL_MASTER_KEY than tampering — the row hashes are keyed, so a different key invalidates every row at once, while a tamper leaves everything before the edited row intact.',
  'audit.verifyMeaning':
    'A failure means a row was changed, removed, or added by something other than this panel. The log cannot repair itself; take a backup and compare it.',

  // ── Resources ────────────────────────────────────────────────────────────
  'resources.title': 'Resources',
  'resources.memory': 'Memory',
  'resources.cpu': 'CPU',
  'resources.disk': 'Volume',
  'resources.database': 'Database',
  'resources.usedOfLimit': '{used} of {limit}',
  'resources.noLimit': 'No limit reported by this container, so there is no percentage to show.',
  'resources.measuring': 'Measuring…',
  'resources.cpuOfQuota': '{percent} of {cores} cores',
  'resources.hostWide':
    'These figures describe the host, not the panel: the cgroup could not be read, and the host has far more memory than this container may use.',
  'resources.available': '{available} available',
  'resources.watchdog': 'Alerts',
  'resources.watchdogOff': 'The watchdog is switched off, so nothing is being watched.',
  'resources.armed': 'Watching, alerting at {threshold}',
  'resources.disarmedNoLimit': 'Off: this container reports no memory limit, so there is nothing to be a percentage of.',
  'resources.disarmedUnavailable': 'Off: the figure cannot be read here.',
  'resources.disarmedDisabled': 'Off: the watchdog is disabled.',
  'resources.above': 'Above the threshold since {time}',
  'resources.clearing': 'Below the clear line since {time}; recovery is sent once it stays there for {window}.',
  'resources.oomKills': '{count} processes killed for memory',
  'resources.oomNoBaseline': 'The kill counter has not been read yet.',
  'resources.uncleanRestart':
    'The previous run did not shut down cleanly. It was last seen at {time} using {used}.',
  'resources.cleanRestart': 'The previous run shut down cleanly.',
  'resources.notChecked': 'The previous run was not checked, because the watchdog is off.',
  'resources.sampledAt': 'Sampled {time}',

  // ── Errors, keyed by the server's code enum ──────────────────────────────
  'error.unauthenticated': 'You are not signed in.',
  'error.stepUpRequired': 'That action needs a fresh confirmation.',
  'error.csrfInvalid': 'The request was rejected for safety. Reload the page and try again.',
  'error.rateLimited': 'Too many requests. Try again in {seconds} seconds.',
  /** A 429 with no usable `Retry-After`: the wait is real but its length is not known. */
  'error.rateLimitedNoWait': 'Too many requests. Wait a moment, then try again.',
  'error.authInProgress': 'An authentication attempt is already running.',
  'error.badCredentials': 'Those credentials were not accepted.',
  'error.weakPassword': 'That password is too weak or too common.',
  'error.notFound': 'That does not exist.',
  'error.conflict': 'That cannot be done in the panel’s current state.',
  'error.tooLarge': 'That request was too large.',
  'error.insufficientStorage':
    'There is not enough room on the volume for another project. Free some space and try again.',
  'error.badRequest': 'The panel could not read that request.',
  'error.server': 'Something went wrong on the server. The reason is in the log, not here.',
  'error.network': 'The panel could not be reached.',
  'error.unknown': 'Something went wrong.',

  // ── Not found ────────────────────────────────────────────────────────────
  'notFound.title': 'No such page',
  'notFound.explain': 'This address is not part of the panel.',
  'notFound.home': 'Go to projects',
} as const;

/** The shape every other locale is declared against. */
export type Dict = Record<keyof typeof en, string>;

export type TranslationKey = keyof typeof en;
