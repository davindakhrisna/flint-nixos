#!/usr/bin/env bash
# Switch power profiles across: balanced -> performance -> power-saver -> balanced

current=$(powerprofilesctl get)

case "$current" in
power-saver)
	candidates=(balanced performance)
	;;
balanced)
	candidates=(performance power-saver)
	;;
performance)
	candidates=(power-saver balanced)
	;;
*)
	candidates=(balanced power-saver)
	;;
esac

for next in "${candidates[@]}"; do
	if powerprofilesctl set "$next" 2>/dev/null; then
		notify-send -t 2000 -a "Waybar" "Power Profile" "Active profile: <b>${next}</b>" -i "battery"
		break
	fi
done
