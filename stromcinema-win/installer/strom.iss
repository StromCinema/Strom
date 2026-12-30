; Strøm – Windows installer (Inno Setup 6)
;
; Built by:  npm run dist:win   (packages the app, then runs installer\make-setup.cjs, which calls this script)
; Needs:     release\Strom-win32-x64\   (from npm run pack:win)
;            vendor\mpv\mpv.exe         (+ the other files from the mpv download)
;            vendor\ffmpeg\ffmpeg.exe   (+ ffprobe.exe, dovi_tool.exe, licences)
; Result:    release\Strom-Setup-<version>.exe
;
; Installed layout (the app already looks here):
;   {app}\Strom.exe
;   {app}\mpv\mpv.exe
;   {app}\ffmpeg\ffmpeg.exe, ffprobe.exe, dovi_tool.exe
; Settings, library cache and covers stay in %APPDATA%\Strom and are kept on uninstall and update.

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#define AppName "Strøm"
#define AppExe "Strom.exe"
#define Src "..\release\Strom-win32-x64"
#define Vendor "..\vendor"
#define FwRule "Strom server"

[Setup]
; never change AppId: it is how Windows knows a new setup is an update of the installed Strøm
AppId={{8F3C2A51-6B7D-4E2A-9C1F-5D0A7E3B9C42}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=StromCinema
AppPublisherURL=https://github.com/StromCinema/StromCinema
AppSupportURL=https://github.com/StromCinema/StromCinema/issues
DefaultDirName={autopf}\Strom
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
OutputDir=..\release
OutputBaseFilename=Strom-Setup-{#AppVersion}
SetupIconFile=..\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
Compression=lzma2/max
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; admin: Program Files + the firewall rule for the TVs
PrivilegesRequired=admin
WizardStyle=modern
CloseApplications=force
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "firewall"; Description: "Let the TVs on my home network reach the Strøm server (Windows Firewall rule)"
Name: "autostart"; Description: "Start Strøm when Windows starts (the TVs always find the server)"
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "{#Src}\*"; DestDir: "{app}"; Excludes: "mpv\PUT-MPV-HERE.txt"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Vendor}\mpv\*"; DestDir: "{app}\mpv"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Vendor}\ffmpeg\*"; DestDir: "{app}\ffmpeg"; Flags: ignoreversion recursesubdirs createallsubdirs

[InstallDelete]
; a placeholder from the old zip version
Type: files; Name: "{app}\mpv\PUT-MPV-HERE.txt"

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon
Name: "{userstartup}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: autostart

[Run]
; firewall: remove an old rule first so an update never leaves two
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""{#FwRule}"""; Flags: runhidden; Tasks: firewall
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall add rule name=""{#FwRule}"" dir=in action=allow program=""{app}\{#AppExe}"" enable=yes profile=private,domain"; Flags: runhidden; Tasks: firewall; StatusMsg: "Allowing the TVs to reach the server..."
Filename: "{app}\{#AppExe}"; Description: "Start Strøm now"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{sys}\netsh.exe"; Parameters: "advfirewall firewall delete rule name=""{#FwRule}"""; Flags: runhidden; RunOnceId: "RemoveFirewallRule"

[Code]
// Strøm (and the mpv / ffmpeg it started) must not be running while its files are replaced or removed.
procedure StopStrom();
var
  Code: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM {#AppExe}', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Sleep(700);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopStrom();
  Result := '';
end;

function InitializeUninstall(): Boolean;
begin
  StopStrom();
  Result := True;
end;
