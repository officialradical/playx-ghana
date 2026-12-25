import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const allowedSports = ["football", "basketball", "tennis"] as const;
type Sport = typeof allowedSports[number];

function obj(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function arr(...values: unknown[]): any[] {
  for (const value of values) if (Array.isArray(value)) return value;
  return [];
}

async function getFootballFixtures(token: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Accra",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((p) => p.type === type)?.value || "";
  const date = `${part("year")}-${part("month")}-${part("day")}`;
  const params = new URLSearchParams({
    api_token: token,
    include: "participants;scores;state;league",
  });
  const end = new Date(new Date(date + "T00:00:00Z").getTime() + 6 * 86400000)
    .toISOString().slice(0, 10);
  const url = `https://api.sportmonks.com/v3/football/fixtures/between/${date}/${end}?${params}`;
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  const body = await response.text();
  let payload: any;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error(`Sportmonks returned invalid JSON (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    throw new Error(payload?.message || payload?.error || `Sportmonks returned HTTP ${response.status}.`);
  }

  const fixtures = arr(payload.data, payload.results, payload.fixtures);

  // Pull the 1X2 (Fulltime Result) market in one odds-feed request.
  // If the account does not include odds access, fixtures still load with unavailable prices.
  const oddsByFixture = new Map<string, { one: string | null; draw: string | null; two: string | null }>();
  try {
    const oddsParams = new URLSearchParams({
      api_token: token,
      include: "market;bookmaker",
      "filters[markets]": "1",
      per_page: "100",
    });
    const oddsResponse = await fetch(
      `https://api.sportmonks.com/v3/football/odds/pre-match?${oddsParams}`,
      { headers: { Accept: "application/json" } },
    );
    const oddsBody = await oddsResponse.text();
    let oddsPayload: any;
    try {
      oddsPayload = JSON.parse(oddsBody);
    } catch {
      throw new Error(`Sportmonks odds returned invalid JSON (HTTP ${oddsResponse.status}).`);
    }
    if (!oddsResponse.ok) {
      throw new Error(oddsPayload?.message || oddsPayload?.error || `Sportmonks odds returned HTTP ${oddsResponse.status}.`);
    }
    const oddsRows = arr(oddsPayload.data, oddsPayload.results);
    for (const odd of oddsRows) {
      if (Number(odd?.market_id ?? odd?.market?.id) !== 1) continue;
      const fixtureId = String(odd?.fixture_id ?? odd?.fixture?.id ?? "");
      if (!fixtureId) continue;
      const label = String(odd?.label || odd?.name || "").trim().toLowerCase();
      const value = String(odd?.value ?? "").trim();
      if (!value || !/^\d+(\.\d+)?$/.test(value) || Number(value) <= 1) continue;
      const current = oddsByFixture.get(fixtureId) || { one: null, draw: null, two: null };
      if (["home", "1", "1x2 home"].includes(label)) current.one = value;
      else if (["draw", "x", "tie"].includes(label)) current.draw = value;
      else if (["away", "2", "1x2 away"].includes(label)) current.two = value;
      oddsByFixture.set(fixtureId, current);
    }
  } catch (error) {
    console.error("Sportmonks odds feed unavailable:", error);
  }

  const events = fixtures.map((fixture: any) => {
    const participants = arr(fixture.participants);
    const home = participants.find((team: any) => team?.meta?.location === "home") || participants[0] || {};
    const away = participants.find((team: any) => team?.meta?.location === "away") || participants[1] || {};
    const scores = arr(fixture.scores);
    const scoreFor = (team: any) => {
      const row = scores.find((s: any) =>
        String(s?.description || "").toLowerCase() === "current" &&
        Number(s?.participant_id) === Number(team?.id)
      ) || scores.find((s: any) => Number(s?.participant_id) === Number(team?.id));
      return row?.score?.goals ?? null;
    };
    const homeScore = scoreFor(home);
    const awayScore = scoreFor(away);
    const state = obj(fixture.state);
    return {
      id: fixture.id,
      home_team: { name: home.name || "Home team", logo: home.image_path || "" },
      away_team: { name: away.name || "Away team", logo: away.image_path || "" },
      home_score: homeScore,
      away_score: awayScore,
      score: homeScore !== null || awayScore !== null
        ? `${homeScore ?? "-"} - ${awayScore ?? "-"}`
        : "",
      status: state.name || state.state || "Scheduled",
      start_time: fixture.starting_at || "",
      tournament: fixture.league?.name || "Football",
      sport: "football",
      odds: {
        ...(oddsByFixture.get(String(fixture.id)) || { one: null, draw: null, two: null }),
        market: "1X2",
        provider: "Sportmonks",
        suspended: false,
      },
    };
  });
  return events;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  const headers = { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (req.method !== "GET") {
    return new Response(JSON.stringify({ success: false, message: "Only GET requests are allowed." }), {
      status: 405, headers,
    });
  }

  const token = Deno.env.get("SPORTMONKS_API_TOKEN");
  if (!token) {
    return new Response(JSON.stringify({
      success: false,
      message: "SPORTMONKS_API_TOKEN is missing from Supabase Edge Function Secrets.",
    }), { status: 500, headers });
  }

  const requested = (new URL(req.url).searchParams.get("sport") || "all").toLowerCase();
  if (requested !== "all" && !allowedSports.includes(requested as Sport)) {
    return new Response(JSON.stringify({
      success: false,
      message: "Unsupported sport. Use football, basketball, tennis, or all.",
    }), { status: 400, headers });
  }

  const sports: Sport[] = requested === "all" ? [...allowedSports] : [requested as Sport];
  const results = await Promise.all(sports.map(async (sport) => {
    if (sport !== "football") {
      return { sport, count: 0, events: [], error: "Sportmonks connection currently provides football data only." };
    }
    try {
      const events = await getFootballFixtures(token);
      return { sport, count: events.length, events, error: null };
    } catch (error) {
      console.error("Sportmonks football API error:", error);
      return {
        sport, count: 0, events: [],
        error: error instanceof Error ? error.message : "Could not load Sportmonks football fixtures.",
      };
    }
  }));

  return new Response(JSON.stringify({ success: true, updatedAt: new Date().toISOString(), results }), {
    status: 200, headers,
  });
});
