startup-begin = Addon is loading
startup-finish = Addon is ready
menuitem-translate = Translate with ImmersiveTranslate(Ctrl/Cmd+Shift+B)
menuView-tasks = View Immersive translate tasks(Ctrl/Cmd+Shift+H)
pref-shortcut-duplicate-error = This shortcut is already used by another plugin action. Plugin shortcuts must be unique.
pref-shortcut-native-conflict-error = Shift+letter is reserved by Zotero item-list navigation and cannot be used as a plugin shortcut.
pref-shortcut-conflict-guidance = Custom shortcuts may conflict with Zotero or system shortcuts. Conflicting values are allowed, but Zotero or the system may handle them first.

prefs-title = Immersive Translate
item-filed-status = Translation Status

translateMode-all = Bilingual mode & Translation only
translateMode-dua = Bilingual mode
translateMode-translation = Translation only

translateModel-qwen = Qwen
translateModel-kimi-qwen = Kimi + Qwen(Limited Test)
translateModel-kimi-deepseek = Kimi + DeepSeek(Limited Test)
translateModel-deepseek = DeepSeek
translateModel-doubao = Doubao
translateModel-glm-4-plus = GLM 4.7
translateModel-OpenAI = OpenAI
translateModel-Gemini = Gemini
translateModel-glm-4-flash = GLM-4-Flash

auto = Auto
ocr_workaround_enable = Enable
ocr_workaround_disable = Disable

font_family_serif = Serif
font_family_sans-serif = Sans-serif
font_family_script = Script

dual_mode_lort = Side-by-side: Original | Translation
dual_mode_ltro = Side-by-side: Translation | Original
dual_mode_uodt = Page Alternation: Original Text First
dual_mode_utdo = Page Alternation: Translation First

layoutModel-version-2 = Version 2
layoutModel-version-3 = Version 3

confirm-title = Translate Confirm
confirm-options = Options
confirm-article-single = Selected article
confirm-article-multiple = { $count } selected items. First item shown below.
confirm-article-unknown = Untitled article
confirm-article-metadata-unknown = Author/year unavailable
confirm-enable-compatibility = Enable compatibility mode
confirm-enable-compatibility-description = Enabling this will improve PDF compatibility, but will increase the output file size.
confirm-enable-ocr-workaround = Enable OCR temporary solution
confirm-enable-ocr-workaround-description = When your scanned/image-based PDF file has undergone OCR processing and is in black text on a white background, you can try enabling the OCR version of the temporary solution. This solution will add white rectangular blocks below the translated text to cover the original content.
confirm-translate-model = Translation model
confirm-translate-mode = Translation mode
confirm-target-language = Target language
confirm-yes = Confirm
confirm-cancel = Cancel

task-no-pdf = No PDF found for translation

column-item = Item
column-attachment = Attachment
column-target-language = Target Language
column-translate-model = Translation Model
column-translate-mode = Translation Mode
column-pdfId =  Task ID
column-status = Task Status
column-stage = Current Stage
column-progress = Translate Progress
column-error = Error Message

task-uncomplete = Task not completed
task-select-tip = Please select a task
task-copy-success = Task ID Copied!
task-cancel-success = Task canceled successfully
task-cancel-tip = Only unstarted tasks can be canceled

task-status-queued = Pending start
task-status-uploading = Uploading
task-status-translating = Translating
task-status-success = Success
task-status-failed = Failed
task-status-canceled = Canceled

task-stage-queued = Queuing
task-stage-uploading = Uploading PDF
task-stage-parse-pdf = Parsing PDF
task-stage-DetectScannedFile= Checking if it is a scanned version
task-stage-ParseLayout= Parsing page layout
task-stage-ParseParagraphs= Parsing paragraphs
task-stage-ParseFormulasAndStyles = Parsing formulas & styles
task-stage-RemoveCharDescent = Correcting character offset
task-stage-TranslateParagraphs = Translating paragraphs
task-stage-Typesetting = Typesetting
task-stage-AddFonts = Adding fonts
task-stage-GenerateDrawingInstructions = Exporting PDF
task-stage-SubsetFont = Subsetting font
task-stage-SavePDF = Generating PDF
task-stage-prepareFileDownload = Processing file
task-stage-ParseTable = Parsing table
task-stage-WaitingInLine = Queuing
task-stage-CreateTask = Creating task
task-stage-downloading = Downloading
task-stage-completed = Translate completed
task-stage-preparing = Preparing upload
task-stage-submitting = Submitting task
task-stage-submitted = Submitted, awaiting processing
task-stage-awaitingDelivery = Awaiting download
task-stage-paused = Paused
task-stage-submissionUnknown = Submission unconfirmed
task-detail-empty = Select any task to view full details and error messages; double-click a row to copy its task ID.

# Network and download related strings
network-slow-title = Slow Network Access
network-slow-message = Download is taking longer than expected. The current task keeps its original ID. Do not submit another translation to retry downloading.
network-slow-dont-remind = Don't remind again
oidc-clear-confirm = Clearing hides the list and pauses undispatched tasks. Started tasks may still submit, incur charges, download or add attachments. It does not cancel remote work or refund charges. Continue?
oidc-delivery-confirm = The previous attachment import is uncertain. Fetching the original result again may add duplicate attachments. It will not create another translation. Continue?
oidc-new-confirm = This is a new task. The server may already have accepted the previous one, so this may translate and charge again. Continue to translation options?
oidc-legacy-select = Select the old item numbers for this batch, separated by commas. Only existing task IDs will be recovered; no translation will be created.
oidc-legacy-confirm = This batch may add old result attachments again. Only original results will be fetched; no translation will be submitted. Continue?
oidc-legacy-summary = Old task recovery results
oidc-legacy-item-unidentified = Details unavailable
oidc-legacy-adopted = { $source }: Recovered
oidc-legacy-already-adopted = { $source }: Already recovered or closed
oidc-legacy-failed =
    { $code ->
        [state_retry_required] { $source }: Saving locally could not be confirmed. Restore storage access, then click Retry to reload the task list. If the old task is not listed, select it again under Reconnect Selected Legacy Tasks. No new translation was submitted.
       *[other] { $source }: Failed ({ $code })
    }
oidc-legacy-not-attempted = { $source }: Not attempted ({ $code })
oidc-legacy-no-pdf-id = No original task ID
oidc-task-delivered-pending = Attachments added; local completion pending
oidc-tag-failed = Attachment imported, but saving its tag failed.
oidc-open-failed = Attachment imported, but opening the reader failed.
oidc-temporary-cleanup-failed = The temporary copy of the downloaded PDF could not be deleted.
oidc-error = Operation paused (code: { $code }). Review the task before retrying.
oidc-business-rejected = The translation service rejected the request or the task failed. Check the task status, account quota, or PDF file before retrying.
oidc-translation-failed = PDF translation did not complete on the server. Review the task in Task Manager before resubmitting.
oidc-business-response-unknown = No confirmed response was received from the translation server. Review the task in Task Manager before retrying to avoid duplicates.
oidc-business-response-invalid = The translation server returned an unrecognized response. Review the task status and try again later.
oidc-file-transfer-failed = Uploading the PDF or downloading the translated file failed. Check your network connection and retry from Task Manager.
oidc-file-empty = The downloaded translated file was empty. Try fetching the original result again from Task Manager later.
oidc-attachment-missing = The selected PDF attachment could not be found (it may have been moved or deleted).
oidc-guard-invalid-token = Your sign-in session expired and could not be refreshed automatically. Sign out and sign in again from plugin settings.
oidc-task-in-progress = This task is already in progress. Please wait instead of submitting it again.
oidc-task-unavailable = This task is no longer available for this action. Refresh Task Manager to check its latest status.
oidc-task-already-delivered = The translated attachments for this task have already been imported.
oidc-manual-new-task-required = This task does not have a remote task ID yet. Start a new translation task manually if needed.
oidc-login-required = Sign in from plugin settings first. This event has not been queued.
oidc-submission-unknown = Submission outcome unknown. Do not automatically resubmit; a new task may charge again.
oidc-delivery-unknown = Attachment import outcome unknown. Confirm possible duplicates before fetching the original result again.
oidc-storage-error = Local state could not be committed. Free disk space or restore access, then retry. Do not delete the state database.
oidc-file-configuration = The file URL is not an allowed HTTPS address. The original task ID is retained. Correct the address source before fetching the original result again.
oidc-session-SigningIn = Waiting for browser sign-in
oidc-session-CommittingSignIn = Finishing sign-in (cannot cancel)…
oidc-restart-required = Restart Zotero to finish activating this version. Click "Restart Zotero Now", or quit and reopen Zotero later. If this version is installed and enabled after restarting, you do not need to install it again.
oidc-restart-now = Restart Zotero Now
oidc-restart-later = Restart Later
oidc-install-updated = Updated to v{ $version }. Ready to use without restarting.
oidc-temporary-install-unverified = Zotero cannot verify which version was loaded before this temporary install. Use the isolated development profile with pnpm start, or install a regular XPI. Temporary installs do not survive a restart.
oidc-session-Restoring = Checking saved sign-in…
oidc-session-Ready = Signed in
oidc-session-Disposed = Stopped
oidc-account-restoring-tasks = Signed in. Restoring translation tasks…
oidc-account-cancelling = Cancelling sign-in…
oidc-account-signing-out = Signing out…
oidc-account-error = The account action could not be completed. Try again.
oidc-account-sign-out-title = Sign out of the Zotero plugin?
oidc-account-sign-out-message = Signing out here does not sign you out of the website. To use a different account, switch accounts on the international website (immersivetranslate.com) before signing in here again.
oidc-account-sign-out-confirm = Sign out
oidc-logout-not-persisted = Sign-out was not fully saved. This process is paused, but a restart may try the old credential again. Restore storage access and retry sign-out.
oidc-logout-residual = The recovery pointer was cleared, but removing the credential failed. Automatic recovery is disabled; residual stored data may remain.
oidc-logout-revocation = Signed out locally; remote revocation was not confirmed. This does not sign out of the website.
oidc-forbidden = This account or application grant is not allowed. No refresh or Key fallback was attempted.
oidc-unavailable = Authentication dependencies or configuration are unavailable. Refreshing repeatedly will not resolve this.
oidc-engine-unavailable = Translation is paused because the local engine could not start. Check the reported configuration or storage error.
oidc-abandon-confirm = Abandon the selected local task? Local tracking will stop and its task details will be removed. This does not cancel remote translation or refund charges; uncertain remote work may still complete or incur charges. An old source keeps its deduplication record and cannot be adopted again.
oidc-abandon-list-recovery-title = Local task abandoned
oidc-abandon-list-recovery-message = The selected task was removed, but the remaining tasks could not be loaded. Restore storage access and click Retry to reload the list. You do not need to abandon the task again.
