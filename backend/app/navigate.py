"""Voice commands for the dashboard: "go to Fusion Connect" (open an agent) and "tell Hack! ..." (message an agent).

Pure functions (no I/O) so the matching can be tested on its own. Handles recognition errors ("back in 26" for "backend-26"),
number words ("twenty six"), partial names ("mujoco") and reports no match / several matches instead of guessing."""
import os
import re
import time
from difflib import SequenceMatcher

THRESHOLD = 0.72      # minimum score to count as a match
AMBIGUOUS_GAP = 0.06  # candidates this close to the best are "several matches"
PENDING_S = 90        # how long a "which one?" / "shall I send it?" question stays open

_UNITS = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
_TENS = {w: 20 + 10 * i for i, w in enumerate("twenty thirty forty fifty sixty seventy eighty ninety".split())}
_STOP = {"the", "a", "an", "my", "agent", "agents", "chat", "screen", "page", "session", "window", "card", "please", "to", "me", "in", "on", "of", "at", "and", "for"}
_ORD = [({"first", "1st"}, 0), ({"second", "2nd"}, 1), ({"third", "3rd"}, 2), ({"fourth", "4th"}, 3)]
_CARD = [({"1"}, 0), ({"2"}, 1), ({"3"}, 2), ({"4"}, 3)]  # "two" / "number two" (digits after number-word conversion)

_STRONG = r"take me to|take me over to|bring me to|go to|navigate to|switch to|jump to|change to|move to"
_WEAK = r"open up|open|show me|show|bring up|pull up|let me see|talk to"
_INTENT = re.compile(rf"^(?:(?:hey|ok|okay|please|can you|could you|would you|vedha)\s+)*(?P<verb>{_STRONG}|{_WEAK})\s+(?P<rest>.+)$")
_TAIL = re.compile(r"\s+(?P<w>agent|chat|screen|page|session|window|please)$")


def _tokens(text: str) -> list[str]:
    """lowercase words; number words become digits ('twenty six' -> '26')."""
    words = re.findall(r"[a-z0-9]+", text.lower())
    out, i = [], 0
    while i < len(words):
        w = words[i]
        if w in _TENS:
            n = _TENS[w]
            if i + 1 < len(words) and words[i + 1] in _UNITS and 1 <= _UNITS[words[i + 1]] <= 9:
                n += _UNITS[words[i + 1]]
                i += 1
            out.append(str(n))
        elif w in _UNITS:
            out.append(str(_UNITS[w]))
        else:
            out.append(w)
        i += 1
    return out


def _content(tokens: list[str]) -> list[str]:
    kept = [t for t in tokens if t not in _STOP or t.isdigit()]
    return kept or tokens


def _sim(a: str, b: str) -> float:
    if a == b:
        return 1.0
    if a.isdigit() or b.isdigit():
        return 0.0  # numbers must match exactly: 26 is not 35
    if min(len(a), len(b)) >= 3 and (a.startswith(b) or b.startswith(a)):
        return 0.9
    return SequenceMatcher(None, a, b).ratio()


def score(spoken: list[str], alias: list[str]) -> float:
    if not spoken or not alias:
        return 0.0
    cover = sum(max(_sim(s, n) for n in alias) for s in spoken) / len(spoken)           # how much of what was said is in the name
    used = sum(max(_sim(n, s) for s in spoken) for n in alias) / len(alias)             # how much of the name was said
    by_tokens = cover * (0.8 + 0.2 * used)
    joined = SequenceMatcher(None, "".join(spoken), "".join(alias)).ratio() * 0.95       # "back end 26" vs "backend 26"
    return max(by_tokens, joined)


def _aliases(a: dict, tier: int) -> list[tuple[list[str], float]]:
    """(tokens, weight). Tier 1: the name on the card, then the auto-generated original name (a little weaker).
    Tier 2 (used only when no name matches): the auto title and the folder name."""
    if tier == 1:
        pairs = [(a.get("name"), 1.0), (a.get("origName"), 0.93)]
    else:
        pairs = [(a.get("title"), 0.9)] + ([(os.path.basename(a["cwd"].rstrip("/")), 0.9)] if a.get("cwd") else [])
    return [(_content(_tokens(n)), w) for n, w in pairs if n and _tokens(n)]


def rank(spoken_text: str, agents: list[dict]) -> list[tuple[float, dict]]:
    spoken = _content(_tokens(spoken_text))
    def best(tier: int):
        return sorted(((max((score(spoken, al) * w for al, w in _aliases(a, tier)), default=0.0), a) for a in agents), key=lambda x: -x[0])
    first = best(1)
    return first if first and first[0][0] >= THRESHOLD else best(2)


def _say(name: str) -> str:
    """Names like "Hack!" are spoken without the trailing mark (no "Hack!?" or "Hack!.")."""
    return name.rstrip("!?. ") or name


def _names(items: list[dict]) -> str:
    n = [_say(a["name"]) for a in items]
    return n[0] if len(n) == 1 else ", ".join(n[:-1]) + " and " + n[-1]


def _select(phrase: str, agents: list[dict]):
    """('one', agent) | ('many', [agents]) | ('none', [near agents])"""
    ranked = rank(phrase, agents)
    good = [(s, a) for s, a in ranked if s >= THRESHOLD]
    if not good:
        return "none", [a for s, a in ranked[:3] if s >= 0.5]
    close = [a for s, a in good if good[0][0] - s <= AMBIGUOUS_GAP][:4]
    return ("one", close[0]) if len(close) == 1 else ("many", close)


def _clean(phrase: str) -> str:
    said = re.sub(r"^(?:the|my)\s+", "", " ".join(re.findall(r"[A-Za-z0-9']+", phrase)), flags=re.I)
    return said


_YES = re.compile(r"\b(yes|yeah|yep|yup|send|sent|sand|go ahead|confirm|approve|okay|ok|sure|do it|proceed)\b")
_NO = re.compile(r"\b(no|nope|cancel|discard|don'?t|do not|stop|never ?mind|wait|hold on)\b")
_DIRECT = re.compile(r"[,;]?\s*\b(?:directly|right away|straight away|immediately|just send it|without (?:asking|confirmation|confirming)|no need (?:to confirm|for confirmation)|(?:don'?t|do not) ask)\b[,;.]?", re.I)
_MSG_STRONG = r"send (?:a |an |the )?(?:quick |short )?(?:message|note|text|msg) to|send (?:this |it )?to|drop (?:a )?(?:message|note) (?:to|for)"
_MSG_WEAK = r"message|tell"
_MSG = re.compile(rf"^(?:(?:hey|ok|okay|please|can you|could you|vedha)[,.]?\s+)*(?P<verb>{_MSG_STRONG}|{_MSG_WEAK})\s+(?P<rest>.+)$", re.I | re.S)
_LEAD = {"to", "that", "saying", "say", "and"}


def _split_message(rest: str, agents: list[dict]):
    """'Hack! the build is broken' -> (agent phrase, message). The agent name is the shortest prefix that matches best."""
    words = rest.split()
    best = None
    for k in range(1, min(6, len(words)) + 1):
        ranked = rank(" ".join(words[:k]), agents)
        if ranked and ranked[0][0] >= THRESHOLD and (best is None or ranked[0][0] > best[0] + 0.0005):
            best = (ranked[0][0], k)
    if not best:
        return None, rest
    k = best[1]
    while k < len(words) and re.sub(r"[^a-z]", "", words[k].lower()) in {"agent", "chat", "session", "screen", "page"}:
        k += 1  # "tell CAD agent to ..." : "agent" belongs to the name, not the message
    best = (best[0], k)
    msg = words[best[1]:]
    while msg and re.sub(r"[^a-z]", "", msg[0].lower()) in _LEAD and re.sub(r"[^a-z]", "", msg[0].lower()):
        msg = msg[1:]
    text = " ".join(msg).lstrip(" :,-").strip()
    return " ".join(words[: best[1]]), (text[:1].upper() + text[1:]) if text else ""


def _act(a: dict, then: dict) -> tuple[dict, dict | None]:
    """Carry out (or ask about) an action for one resolved agent."""
    name = a["name"]
    offline = a["status"] == "offline"
    if then["act"] == "open":
        note = " It is offline: you can read its history, and sending a message will start it." if offline else ""
        return {"say": f"Opening {_say(name)}.{note}", "end": False, "open": a["id"]}, None
    if a.get("control") in ("readonly", "fork"):
        why = "its history only" if a.get("control") == "readonly" else "open in a plain terminal"
        return {"say": f"I can't message {_say(name)}: it is {why}. Open it in the dashboard first.", "end": False}, None
    msg = then.get("message", "")
    if not msg:
        return {"say": f"What should I tell {_say(name)}?", "end": False}, {"kind": "text", "id": a["id"], "direct": then.get("direct", False), "t": time.time()}
    if then.get("direct"):
        return {"say": "", "end": False, "send": {"id": a["id"], "message": msg}}, None
    note = " It is offline, so sending will start it." if offline else ""
    say = f"To {_say(name)}: {msg.rstrip(' .')}. Shall I send it?{note}"
    return ({"say": say, "end": False, "confirm": {"agent": name, "message": msg}},
            {"kind": "confirm", "id": a["id"], "message": msg, "t": time.time()})


def _resolve(phrase: str, agents: list[dict], strong: bool, then: dict):
    kind, found = _select(phrase, agents)
    if kind == "one":
        return _act(found, then)
    if kind == "many":
        return ({"say": f"I found {len(found)} agents: {_names(found)}. Which one?", "end": False},
                {"kind": "choice", "ids": [a["id"] for a in found], "then": then, "t": time.time()})
    if not strong:
        return None, None  # not about an agent: let Vedha handle it as a normal turn
    hint = f" Did you mean {_names(found)}?" if found else ""
    return {"say": f"I couldn't find an agent called {_clean(phrase)}.{hint}", "end": False}, None


def handle(text: str, agents: list[dict], pending: dict | None, vedha_id: str | None = None) -> tuple[dict | None, dict | None]:
    """Returns (response, new pending). response None = not a command; carry on as a normal turn.
    A response with "send" means: deliver that message now (the caller does the I/O and words the result)."""
    toks = _tokens(text)
    words = set(toks)
    live = pending if pending and time.time() - pending["t"] < PENDING_S else None
    targets = [a for a in agents if a["id"] != vedha_id]  # Vedha is never a message target

    if live and live["kind"] == "confirm":
        if _NO.search(text.lower()):
            return {"say": "Okay, cancelled.", "end": False}, None
        if _YES.search(text.lower()):
            return {"say": "", "end": False, "send": {"id": live["id"], "message": live["message"]}}, None
    elif live and live["kind"] == "text":
        if _NO.search(" ".join(toks)) and len(toks) <= 3:
            return {"say": "Okay, cancelled.", "end": False}, None
        a = next((x for x in agents if x["id"] == live["id"]), None)
        if a:
            direct = live["direct"] or bool(_DIRECT.search(text))
            body = _DIRECT.sub(" ", text).strip()
            return _act(a, {"act": "msg", "message": body[:1].upper() + body[1:], "direct": direct})
    elif live and live["kind"] == "choice":
        cands = [a for a in agents if a["id"] in live["ids"]]
        pick = None
        if "last" in words and cands:
            pick = cands[-1]
        else:
            for ws, idx in _ORD + (_CARD if len(toks) <= 2 else []):
                if len(toks) <= 4 and words & ws and idx < len(cands):
                    pick = cands[idx]
                    break
        if not pick:
            r = rank(text, cands)
            if r and r[0][0] >= 0.6 and (len(r) == 1 or r[0][0] - r[1][0] > AMBIGUOUS_GAP):
                pick = r[0][1]
        if pick:
            return _act(pick, live["then"])

    # messaging: "tell Hack! the build is broken", "send a message to Hack! saying hello", "... right away"
    direct = bool(_DIRECT.search(text))
    m = _MSG.match(re.sub(r"\s+", " ", _DIRECT.sub(" ", text)).strip())
    if m:
        strong = bool(re.fullmatch(_MSG_STRONG, m.group("verb"), re.I))
        phrase, msg = _split_message(m.group("rest"), targets)
        if phrase is None:
            if strong:
                return {"say": "I couldn't tell which agent you meant. Say the agent's name after \"send a message to\".", "end": False}, None
            return None, None
        return _resolve(phrase, targets, True, {"act": "msg", "message": msg, "direct": direct})

    # navigation: "go to Fusion Connect"
    m = _INTENT.match(" ".join(re.findall(r"[a-z0-9']+", text.lower())))
    if not m:
        return None, None
    rest, strong = m.group("rest"), bool(re.fullmatch(_STRONG, m.group("verb")))
    while (t := _TAIL.search(rest)):  # "multi agent play agent" / "... screen"
        rest, strong = rest[: t.start()], strong or t.group("w") != "please"
    if not rest.strip() or len(rest.split()) > 8:
        return None, None
    return _resolve(rest, agents, strong, {"act": "open"})


_WAKE = re.compile(r"^(?:hey|hi|hello)[,.!]?\s+(?P<rest>.+)$", re.I | re.S)


def wake(text: str, agents: list[dict], vedha_id: str | None = None) -> dict | None:
    """"Hey Multi Agent Play, ..." -> which agent is being called (and what, if anything, came after the name)."""
    m = _WAKE.match(text.strip())
    if not m:
        return None
    targets = [a for a in agents if a["id"] != vedha_id]
    phrase, rest = _split_message(m.group("rest"), targets)
    if phrase is None:
        return None
    kind, found = _select(phrase, targets)
    if kind == "one":
        note = " It is offline; I can still take your message and start it when you confirm." if found["status"] == "offline" else ""
        return {"kind": "one", "id": found["id"], "name": found["name"], "rest": rest,
                "say": f"{_say(found['name'])} here.{note}" + ("" if rest else " Go ahead.")}
    if kind == "many":
        return {"kind": "many", "say": f"I found {len(found)} agents: {_names(found)}. Say hey, then the full name."}
    return None
