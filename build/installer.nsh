!include "nsDialogs.nsh"
!include "LogicLib.nsh"

; ============================================================
; Title IX Policy Tracker — Interactive NSIS Installer Wizard
; Checks prerequisites, collects API keys via a masked dialog,
; and stores them encrypted with DPAPI on completion.
; ============================================================

customInit {
    ; ---------- Prerequisite: Visual C++ 2015–2022 x64 Redistributable ----------
    ; Registry: HKLM\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64\Installed == "1"
    Push $0 ReadRegStr "$LOCAL_MACHINE\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64" "Installed"

    ${If} $1 == 0
        MessageBox MB_YESNO "The Title IX Policy Tracker installer requires the Microsoft Visual C++ Redistributable (v14.x or newer) to be installed on this system." /SD IDYES IDNO DontInstall
    !endif

    Pop $0
}

ApiKeysPageCreate {
    Title "Policy Tracker API Keys"

    ; ---- Masked password field: Congress.gov API Key (primary, required) ----
    ${NSD_CreatePassword} 0 0 120 % 8 u "Congress.gov API Key (required):"
    Pop $P1

    ; ---- Masked password field: OpenStates API Key (optional) ----
    ${NSD_CreatePassword} 0 130 120 % 8 u "OpenStates API Key (optional, masked):"
    Pop $P2

    ; ---- Masked password field: LegiScan API Key (optional) ----
    ${NSD_CreatePassword} 0 160 120 % 8 u "LegiScan API Key (optional, masked):"
    Pop $P3

    ; ---- Plain text field: LegiScan Session ID (optional) ----
    ${NSD_CreateText} 0 190 100 % 12u "LegiScan Session ID (optional, plain text):"
    Pop $P4

    ; Save & Continue button
    ${NSD_CreateButton} 0 230 80 % 8 u "Save & Continue" Push $0
}

ApiKeysPageLeave {
    ; Capture the values entered in the wizard page into NSIS variables
    ${NSD_GetText} $P1 $Congress_GOV_API_KEY
    ${NSD_GetText} $P2 $OPEN_STATES_API_KEY
    ${NSD_GetText} $P3 $LEGISCAN_API_KEY
    ${NSD_GetText} $P4 $LEGISCAN_SESSION_ID

    ; Confirm to the user that key setup is complete (keys are stored inside the app)
    MessageBox MB_OK "API key setup complete. Keys will be saved in File -> Configure API Keys..."
}

customInstall {
    ; Ensure installation directory exists
    CreateDirectory "$APPDATA\\titleix-policy-tracker"

    ${If} $Congress_GOV_API_KEY != "" || $OPEN_STATES_API_KEY != "" || $LEGISCAN_API_KEY != ""
        SetEnv "CONGRESS_GOV_API_KEY" "$Congress_GOV_API_KEY"
        SetEnv "OPEN_STATES_API_KEY" "$OPEN_STATES_API_KEY"
        SetEnv "LEGISCAN_API_KEY" "$LEGISCAN_API_KEY"
        SetEnv "LEGISCAN_SESSION_ID" "$LEGISCAN_SESSION_ID"

        powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command ^
            "$json = '{\"CONGRESS_GOV_API_KEY\":\"$Congress_GOV_API_KEY\",\"OPEN_STATES_API_KEY\":\"$OPEN_STATES_API_KEY\",\"LEGISCAN_API_KEY\":\"$LEGISCAN_API_KEY\",\"LEGISCAN_SESSION_ID\":\"$LEGISCAN_SESSION_ID\"}'; ^
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($json); ^
            $encrypted = [System.Security.Cryptography.ProtectedData]::Protect($bytes, [Security.Cryptography.ProtectedDataKeyId]::None); ^
            [IO.File]::WriteAllText('$APPDATA\\titleix-policy-tracker\\pending-keys.dpapi', (Convert.ToBase64String($encrypted)))"

        ; Zero out/clear the NSIS variables so keys are not left in plain text on disk
        Delete $Congress_GOV_API_KEY
        Delete $OPEN_STATES_API_KEY
        Delete $LEGISCAN_API_KEY
        Delete $LEGISCAN_SESSION_ID
    !endif

    Pop $0
}
