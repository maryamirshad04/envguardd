"""
Show the anomaly model reacting to normal vs suspicious behaviour.
Run from the repo root:   python -m envguard_ai.demo_scenarios
(needs no database and no server)
"""
import warnings
warnings.filterwarnings("ignore")

from envguard_ai.src.inference import predict_anomaly

# What the model knows about this user's past 30 days: they almost never touch production.
PROFILE = {"prod_ratio": 0.05, "mean_daily": 8, "std_daily": 3}


def events(start_hour, n, event_type, env, ips, gap_minutes=1, status="SUCCESS", day="2026-11-27"):
    out = []
    for i in range(n):
        m = start_hour * 60 + i * gap_minutes
        out.append({
            "timestamp": f"{day}T{m // 60:02d}:{m % 60:02d}:00",
            "event_type": event_type, "environment": env,
            "ip_address": ips[i % len(ips)], "status": status,
        })
    return out


SCENARIOS = {
    "1. NORMAL: dev reads one dev secret at 11:00 on a weekday": dict(
        event={"user_id": "u1", "timestamp": "2026-11-27T11:00:00", "event_type": "secret_read",
               "environment": "development", "ip_address": "10.0.0.5", "status": "SUCCESS"},
        recent=events(10, 3, "secret_read", "development", ["10.0.0.5"], gap_minutes=20)),

    "2. SUSPICIOUS: 3am, reads production, new IP": dict(
        event={"user_id": "u1", "timestamp": "2026-11-28T03:00:00", "event_type": "secret_read",
               "environment": "production", "ip_address": "185.220.101.7", "status": "SUCCESS"},
        recent=[]),

    "3. ATTACK: 3am burst, many production reads from many IPs": dict(
        event={"user_id": "u1", "timestamp": "2026-11-28T03:09:00", "event_type": "secret_read",
               "environment": "production", "ip_address": "9.9.9.9", "status": "SUCCESS"},
        recent=events(3, 8, "secret_read", "production",
                      [f"203.0.113.{i}" for i in range(1, 9)], day="2026-11-28")),

    "4. ATTACK: failed step-up challenges then production delete": dict(
        event={"user_id": "u1", "timestamp": "2026-11-28T02:30:00", "event_type": "secret_delete",
               "environment": "production", "ip_address": "198.51.100.4", "status": "SUCCESS"},
        recent=events(2, 4, "step_up", "production", ["198.51.100.4"], status="STEP_UP_FAILED", day="2026-11-28")),
}

if __name__ == "__main__":
    for title, s in SCENARIOS.items():
        r = predict_anomaly(s["event"], s["recent"], PROFILE)
        verdict = "🚨 FLAGGED -> step-up required" if r["is_anomalous"] else "✅ normal"
        print(f"\n{title}\n   {verdict}   (risk {r['risk_score']}/100)")
        for f in r["contributing_factors"]:
            print(f"     - {f}")
