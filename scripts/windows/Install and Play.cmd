@echo off
rem Double-click to install and play Felt and Dice. Needs internet the first time.
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/dunky224/felt-and-dice/feat/accounts-ui-wiring/scripts/windows/play.ps1 | iex"
pause
