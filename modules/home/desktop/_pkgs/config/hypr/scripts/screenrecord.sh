#!/usr/bin/env bash
# =============================================================================
# Screen Recording Toggle Utility (wf-recorder / wl-screenrec)
# =============================================================================
export PATH="$HOME/.local/bin:$PATH"

RUNTIME_DIR="${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR is not set}/flint"
mkdir -p "$RUNTIME_DIR"
chmod 700 "$RUNTIME_DIR"
PID_FILE="$RUNTIME_DIR/screenrecording.pid"
NAME_FILE="$RUNTIME_DIR/screenrecording.path"

# Check if recording is active
is_recording() {
	local pid
	[ -f "$PID_FILE" ] || return 1
	pid="$(cat "$PID_FILE" 2>/dev/null)"
	[ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
	ps -p "$pid" -o comm= 2>/dev/null | grep -qE '^(wf-recorder|wl-screenrec)$'
}

if is_recording; then
	# --- STOP RECORDING ---
	REC_PID=""
	[ -f "$PID_FILE" ] && REC_PID="$(cat "$PID_FILE" 2>/dev/null)"

	# Send SIGINT to gracefully close the video container
	if [ -n "$REC_PID" ] && kill -0 "$REC_PID" 2>/dev/null; then
		kill -INT "$REC_PID" 2>/dev/null
		for _ in {1..50}; do
			kill -0 "$REC_PID" 2>/dev/null || break
			sleep 0.1
		done
	fi
	rm -f "$PID_FILE"

	SAVED_FILE=""
	[ -f "$NAME_FILE" ] && SAVED_FILE="$(cat "$NAME_FILE" 2>/dev/null)"
	rm -f "$NAME_FILE"

	if [ -n "$SAVED_FILE" ] && [ -f "$SAVED_FILE" ]; then
		echo -n "$SAVED_FILE" | wl-copy
		notify-send -u normal -i media-playback-stop "Screen Recording Stopped" "Saved to $(basename "$SAVED_FILE")"$'\n'"(Path copied to clipboard)"
	else
		notify-send -u normal -i media-playback-stop "Screen Recording Stopped" "Recording saved to ~/Videos"
	fi
else
	# --- START RECORDING ---
	# Ensure ~/Videos exists (handles minimal installs)
	VIDEOS_DIR="${XDG_VIDEOS_DIR:-$HOME/Videos}"
	mkdir -p "$VIDEOS_DIR"

	FILENAME="$VIDEOS_DIR/recording_$(date +%Y-%m-%d_%H-%M-%S).mp4"
	echo "$FILENAME" >"$NAME_FILE"

	# Resolve focused monitor for multi-monitor wl-screenrec compatibility
	MONITOR=""
	if command -v hyprctl >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
		MONITOR="$(hyprctl activeworkspace -j 2>/dev/null | jq -r '.monitor // empty')"
	fi

	# Start recorder (wf-recorder preferred, fallback to wl-screenrec)
	if command -v wf-recorder >/dev/null 2>&1; then
		if [ -n "$MONITOR" ]; then
			wf-recorder -o "$MONITOR" -f "$FILENAME" >/dev/null 2>&1 &
		else
			wf-recorder -f "$FILENAME" >/dev/null 2>&1 &
		fi
		REC_PID=$!
	elif command -v wl-screenrec >/dev/null 2>&1; then
		if [ -n "$MONITOR" ]; then
			wl-screenrec -o "$MONITOR" -f "$FILENAME" >/dev/null 2>&1 &
		else
			wl-screenrec -f "$FILENAME" >/dev/null 2>&1 &
		fi
		REC_PID=$!
	else
		rm -f "$NAME_FILE"
		notify-send -u critical -i dialog-error "Screen Recording Error" "Neither wf-recorder nor wl-screenrec found!"
		exit 1
	fi

	sleep 0.3
	if ! kill -0 "$REC_PID" 2>/dev/null; then
		rm -f "$PID_FILE" "$NAME_FILE"
		notify-send -u critical -i dialog-error "Screen Recording Error" "Recorder failed to start."
		exit 1
	fi

	echo "$REC_PID" >"$PID_FILE"
	notify-send -u normal -i media-record "Screen Recording Started" "Recording to $(basename "$FILENAME")"$'\n'"Trigger again to stop."
fi
