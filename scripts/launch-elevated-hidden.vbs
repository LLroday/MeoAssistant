Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "E:\AgentProject\MeoAssistant"
sh.Run "cmd.exe /c npm start", 0, False
