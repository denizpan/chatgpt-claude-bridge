' Starts the Santral without opening a window (Windows only).
' Copy this file to baslat-gizli.vbs, replace the two REPLACE_ values with your own absolute paths,
' then put a shortcut to baslat-gizli.vbs in the Windows Startup folder if you want it to start at sign-in.
' If a copy is already running, the new one exits by itself.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "REPLACE_WITH_CLONE_PATH\santral"
sh.Run """REPLACE_WITH_NODE_EXE_PATH"" --no-warnings santral.mjs", 0, False
