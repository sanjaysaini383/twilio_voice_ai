(() => {
  const $ = (id) => document.getElementById(id);
  const transcriptEl = $("transcript");
  const statusEl = $("line-status");
  const scorecardEl = $("scorecard");
  const formStatus = $("form-status");
  const callButton = $("call-button");

  let activeCallSid = null;
  let seenTranscript = 0;
  let config = null;

  function fmtNumber(e164) {
    if (!e164) return "";
    const m = e164.match(/^\+1(\d{3})(\d{3})(\d{4})$/);
    return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : e164;
  }

  function setStatus(text, live) {
    statusEl.textContent = text;
    statusEl.classList.toggle("live", Boolean(live));
  }

  function addLine(kind, who, what) {
    const empty = transcriptEl.querySelector(".empty");
    if (empty) empty.remove();
    const li = document.createElement("li");
    li.className = kind;
    const whoEl = document.createElement("span");
    whoEl.className = "who";
    whoEl.textContent = who;
    const whatEl = document.createElement("span");
    whatEl.className = "what";
    whatEl.textContent = what;
    li.append(whoEl, whatEl);
    transcriptEl.append(li);
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
    seenTranscript += 1;
    while (transcriptEl.children.length > 400) transcriptEl.firstChild.remove();
  }

  function showEmpty(text) {
    transcriptEl.innerHTML = "";
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = text;
    transcriptEl.append(li);
  }

  function renderScorecard(card, delivered, channel) {
    scorecardEl.classList.remove("hidden");
    scorecardEl.innerHTML = "";
    const row = document.createElement("div");
    row.className = "score-row";
    row.innerHTML = `<span class="score">${card.score}<small> / 100</small></span>`;
    const headline = document.createElement("span");
    headline.className = "headline";
    headline.textContent = card.headline;
    row.append(headline);
    const dl = document.createElement("dl");
    const rows = [
      ["Worked", card.strengths.join(" "), ],
      ["Cost you", card.weak_spots.join(" ")],
      ["Best line", `“${card.best_line}”`],
      ["Try next", `“${card.line_to_try}”`],
      ["Next round", `pressure ${card.next_pressure}`],
    ];
    for (const [k, v] of rows) {
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      dl.append(dt, dd);
    }
    const delivery = document.createElement("div");
    delivery.className = "delivery";
    delivery.textContent = delivered ? `Sent by ${channel.toUpperCase()} to the caller.` : `${channel.toUpperCase()} delivery unavailable on this deployment; shown here instead.`;
    scorecardEl.append(row, dl, delivery);
  }

  function handleEvent(e) {
    if (e.type === "status" && e.phase === "connected") {
      if (!activeCallSid || activeCallSid !== e.callSid) {
        activeCallSid = e.callSid;
        transcriptEl.innerHTML = "";
        scorecardEl.classList.add("hidden");
      }
    }
    if (activeCallSid && e.callSid !== activeCallSid) {
      if (e.type === "signal" && /dialing/.test(e.note)) {
        activeCallSid = e.callSid;
        transcriptEl.innerHTML = "";
        scorecardEl.classList.add("hidden");
      } else {
        return;
      }
    }
    if (!activeCallSid) activeCallSid = e.callSid;

    switch (e.type) {
      case "status":
        if (e.phase === "connected") setStatus(e.scenario ? `In scene · ${e.scenario}` : "Connected", true);
        if (e.phase === "reconnected") setStatus("Reconnected", true);
        if (e.phase === "ended") setStatus(`Ended${e.mode && !["host", "scene", "coach", "ending"].includes(e.mode) ? ` · ${e.mode}` : ""}`, false);
        addLine("status", "line", e.phase === "connected" ? (e.scenario ? `scene started: ${e.scenario}` : "call connected") : e.phase);
        break;
      case "transcript":
        addLine(e.role === "caller" ? "caller" : "agent", e.role === "caller" ? "caller" : e.speaker, e.text);
        break;
      case "tool":
        addLine("tool", "tool", `${e.name} — ${e.result.length > 140 ? e.result.slice(0, 140) + "…" : e.result}`);
        break;
      case "signal":
        if (/dialing/.test(e.note)) setStatus("Dialing…", true);
        addLine("signal", "signal", e.note);
        break;
      case "scorecard":
        renderScorecard(e.scorecard, e.delivered, e.channel);
        addLine("status", "line", `scorecard ${e.scorecard.score}/100`);
        break;
    }
  }

  function connectEvents() {
    const es = new EventSource("/api/events");
    es.onmessage = (msg) => {
      try {
        handleEvent(JSON.parse(msg.data));
      } catch (err) {
        console.warn("bad event", err);
      }
    };
    es.onerror = () => setStatus("Reconnecting to line…", false);
    es.onopen = () => {
      if (!activeCallSid) setStatus("Waiting for a call", false);
    };
  }

  function renderScenarios(list) {
    const host = $("scenario-list");
    host.innerHTML = "";
    const ordered = [...list].sort((a, b) => Number(b.featured) - Number(a.featured));
    ordered.forEach((s, i) => {
      const label = document.createElement("label");
      label.className = "scenario";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "scenario";
      input.value = s.id;
      if (i === 0) input.checked = true;
      const num = document.createElement("div");
      num.className = "num";
      num.textContent = String(i + 1).padStart(2, "0");
      const title = document.createElement("div");
      title.className = "title";
      title.textContent = s.title;
      const tag = document.createElement("p");
      tag.className = "tag";
      tag.textContent = s.tagline;
      const cast = document.createElement("div");
      cast.className = "cast";
      cast.textContent = `${s.counterpart.name}, ${s.counterpart.role}${s.escalation ? ` · escalates to ${s.escalation.name}` : ""}`;
      label.append(input, num, title, tag, cast);
      host.append(label);
    });
  }

  async function loadConfig() {
    const res = await fetch("/api/config");
    config = await res.json();
    const badge = $("engine-badge");
    badge.textContent = config.mockLlm ? "mock engine" : config.engine;
    badge.classList.toggle("warn", Boolean(config.mockLlm));
    badge.classList.toggle("live", !config.mockLlm);
    const numberEl = $("inbound-number");
    if (config.phoneNumber) {
      numberEl.textContent = fmtNumber(config.phoneNumber);
      numberEl.href = `tel:${config.phoneNumber}`;
    } else {
      numberEl.textContent = "number not configured";
      numberEl.removeAttribute("href");
    }
    renderScenarios(config.scenarios);
    if (!config.twilioConfigured) {
      formStatus.textContent = "Outbound calling is off on this deployment (no Twilio credentials). Use the simulator or dial the number.";
      formStatus.className = "status";
    }
  }

  $("call-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const phone = $("phone").value.trim();
    const scenario = new FormData(ev.target).get("scenario");
    const pressure = $("pressure").value;
    callButton.disabled = true;
    formStatus.className = "status";
    formStatus.textContent = "Placing the call…";
    try {
      const res = await fetch("/api/call-me", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, scenario, pressure }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        formStatus.className = "status error";
        formStatus.textContent = data.error || "Something went wrong.";
      } else {
        activeCallSid = data.callSid;
        transcriptEl.innerHTML = "";
        scorecardEl.classList.add("hidden");
        setStatus("Dialing…", true);
        formStatus.className = "status ok";
        formStatus.textContent = `Ringing you now. ${data.counterpart} picks up after Jules introduces the scene.`;
      }
    } catch (err) {
      formStatus.className = "status error";
      formStatus.textContent = "Network error. Try again.";
    } finally {
      setTimeout(() => (callButton.disabled = false), 4000);
    }
  });

  showEmpty("Nothing on the line yet. Dial in or request a call to watch the transcript, barge-ins, voice switches and tool calls stream here.");
  loadConfig().catch(() => {
    $("engine-badge").textContent = "offline";
  });
  connectEvents();
})();
