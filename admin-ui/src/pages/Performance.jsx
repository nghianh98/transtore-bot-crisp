// Performance: automation, involvement, resolution and satisfaction rates; funnel; customers per day; topics.
import { DailyChart, Fig, Funnel, MonthNav } from "../components/common.jsx";
import { Header } from "../components/ui.jsx";
import { fmtDay, monthLabel, n, pct, tok, usd } from "../lib/format.js";
import { useAnalytics } from "../lib/hooks.js";
import { shownMonth, tagFull, tagLabel, useStore } from "../lib/store.js";

export default function Performance() {
  const s = useStore();
  const m = shownMonth(s);
  const { data: a } = useAnalytics(m);
  const head = <Header title="Performance" desc="How many customers the bot helped this month, and on which topics." right={<MonthNav />} />;
  if (!a) {
    return (
      <>
        {head}
        <p className="loading">Loading numbers for {monthLabel(m)}…</p>
      </>
    );
  }
  const fbTotal = a.feedback.up + a.feedback.down;
  const maxTopic = Math.max(1, ...a.topics.map((t) => t.conv));
  // Each conversation with the bot is in exactly one row: the first three are the bot's alone, the last two needed a person
  const outcomes = [
    ["Customer clicked Helpful", a.confirmed],
    ["Bot answered, no further questions", a.assumed],
    ["Customer left when the bot asked for details", a.abandoned],
    ["A person on the team replied", a.people],
    ["Handed off, the team hasn't replied yet", a.waiting],
  ];
  // Every conversation of the month is in exactly one row
  const who = [
    [
      "The bot, 100%",
      a.botAlone,
      `The bot replied, didn't hand off, and nobody on the team had to reply${a.abandoned ? ` (in ${n(a.abandoned)} of them the customer left when the bot asked for details)` : ""}`,
    ],
    [
      "The bot, then a person",
      a.withPerson,
      `A person on the team replied (${n(a.people)}), or the bot handed off and the team hasn't replied yet (${n(a.waiting)})`,
    ],
    ["Only the team", a.teamOnly, "The bot didn't reply: it was off, the team was online, or the message came from another channel"],
    ["Nobody yet", a.noReply, "Neither the bot nor the team has replied"],
  ];
  const maxWho = Math.max(1, ...who.map((o) => o[1]));
  const maxOut = Math.max(1, ...outcomes.map((o) => o[1]));
  const bot = a.bot;
  const u = a.usage;
  const sr = a.search; // help center search: how often it asked the AI
  const days = a.days.filter((d) => d.customers || d.involved);
  const did = [
    ["Answers sent", bot.answers],
    ["Times it asked for details", bot.askInfo],
    ["Handoffs to the team", bot.handoffs],
    ["Angry customers or badly broken stores", bot.urgent],
    ["Questions without knowledge", bot.gaps],
    ["Nudges sent to quiet customers", bot.nudges],
  ];
  return (
    <>
      {head}
      <section className="sec">
        <div className="figs">
          <Fig
            value={pct(a.resolved, a.customers)}
            label="Automation rate"
            sub={`The bot resolved ${n(a.resolved)} of ${n(a.customers)} conversations by itself`}
          />
          <Fig value={pct(a.involved, a.customers)} label="Involvement rate" sub={`The bot replied in ${n(a.involved)} of ${n(a.customers)} conversations`} />
          <Fig value={pct(a.resolved, a.involved)} label="Resolution rate" sub={`${n(a.resolved)} of ${n(a.involved)} conversations with the bot`} />
          <Fig
            value={pct(a.feedback.up, fbTotal)}
            label="Rated helpful"
            sub={fbTotal ? `${n(a.feedback.up)} Helpful, ${n(a.feedback.down)} Not helpful` : "No customer has clicked a button yet"}
          />
        </div>
        <p className="note">
          Resolved by the bot means the bot replied, didn't hand off, nobody on the team had to reply, and the customer didn't leave when the bot asked for
          details. It includes customers who clicked Helpful and customers who didn't ask anything else, so it's worth reading next to the Rated helpful rate.
        </p>
      </section>

      <section className="sec">
        <h2>Who handled the conversations</h2>
        <table className="tbl" id="whoTable">
          <thead>
            <tr>
              <th>Handled by</th>
              <th className="num">Conversations</th>
              <th className="num">Share</th>
              <th className="barcell hide-sm"></th>
            </tr>
          </thead>
          <tbody>
            {who.map(([l, v, hint]) => (
              <tr key={l}>
                <td>
                  <b>{l}</b>
                  <div className="meta">{hint}</div>
                </td>
                <td className="num">{n(v)}</td>
                <td className="num">{pct(v, a.customers)}</td>
                <td className="barcell hide-sm">
                  <div className="bar" style={{ width: `${(v / maxWho) * 100}%` }} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {a.peoplePending ? (
          <p className="note">Still counting the chats from before the bot started recording when a person replies. The numbers update by themselves.</p>
        ) : null}
      </section>

      <section className="sec">
        <h2>Funnel</h2>
        <Funnel
          steps={[
            { label: "All conversations", v: a.customers },
            { label: "Bot involved", v: a.involved },
            { label: "Resolved by the bot", v: a.resolved },
            { label: "Customer clicked Helpful", v: a.confirmed },
          ]}
        />
      </section>

      <section className="sec">
        <h2>Customers per day</h2>
        <DailyChart
          days={a.days}
          value={(d) => d.customers}
          tipText={(d) => `Day ${d.d}: ${n(d.customers)} customers\nBot involved ${n(d.involved)}, handed off ${n(d.handoffs)}`}
          label={`Customers per day in ${monthLabel(m)}`}
        />
        <details style={{ marginTop: 8 }}>
          <summary className="meta" style={{ cursor: "pointer" }}>
            Show as a table
          </summary>
          <table className="tbl" style={{ marginTop: 8 }}>
            <thead>
              <tr>
                <th>Day</th>
                <th className="num">Customers</th>
                <th className="num">Bot involved</th>
                <th className="num">Handed off</th>
              </tr>
            </thead>
            <tbody>
              {days.length ? (
                days.map((d) => (
                  <tr key={d.d}>
                    <td>{d.d}</td>
                    <td className="num">{n(d.customers)}</td>
                    <td className="num">{n(d.involved)}</td>
                    <td className="num">{n(d.handoffs)}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={4} className="muted">
                    No data yet
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </details>
      </section>

      <section className="sec">
        <h2>Outcomes of conversations with the bot</h2>
        <table className="tbl">
          <thead>
            <tr>
              <th>Outcome</th>
              <th className="num">Conversations</th>
              <th className="num">Share</th>
              <th className="barcell hide-sm"></th>
            </tr>
          </thead>
          <tbody>
            {outcomes.map(([l, v]) => (
              <tr key={l}>
                <td>{l}</td>
                <td className="num">{n(v)}</td>
                <td className="num">{pct(v, a.involved)}</td>
                <td className="barcell hide-sm">
                  <div className="bar" style={{ width: `${(v / maxOut) * 100}%` }} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="sec">
        <div className="sec-h">
          <h2>Topics</h2>
          <a href="#tags">Edit tag list</a>
        </div>
        {a.topics.length ? (
          <>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Tag</th>
                  <th className="num">Conversations</th>
                  <th className="num">Resolved by the bot</th>
                  <th className="barcell hide-sm"></th>
                </tr>
              </thead>
              <tbody>
                {a.topics.map((t) => (
                  <tr key={t.key}>
                    <td>
                      <b>{tagLabel(t.key)}</b>
                      <div className="meta">{tagFull(t.key)}</div>
                    </td>
                    <td className="num">{n(t.conv)}</td>
                    <td className="num">{t.bot ? pct(t.resolved, t.bot) : "–"}</td>
                    <td className="barcell hide-sm">
                      <div className="bar" style={{ width: `${(t.conv / maxTopic) * 100}%` }} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="note">
              Resolved by the bot per topic counts only conversations the bot took part in. {n(a.classified)} resolved conversations were re-tagged by the AI.
            </p>
          </>
        ) : (
          <div className="rows">
            <div className="empty">No conversations have been tagged this month.</div>
          </div>
        )}
      </section>

      <section className="sec">
        <h2>What the bot did</h2>
        <table className="tbl">
          <tbody>
            {did.map(([l, v]) => (
              <tr key={l}>
                <td>{l}</td>
                <td className="num">{n(v)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="note">These counts are approximate: in rare cases two events arriving at once can shift a number by 1 or 2.</p>
      </section>

      <section className="sec">
        <h2>AI usage</h2>
        {u && u.calls ? (
          <>
            <div className="figs mid">
              <Fig value={n(u.calls)} label="AI calls" sub={`About ${tok((u.input + u.output) / u.calls)} tokens per call`} />
              <Fig
                value={tok(u.input)}
                label="Input tokens"
                sub={u.cached ? `${pct(u.cached, u.input)} of them were read from the AI's cache` : "What the bot sent to the AI"}
              />
              <Fig value={tok(u.output)} label="Output tokens" sub="The AI's answers, including its thinking" />
              <Fig
                value={usd(u.cost)}
                label="Estimated cost"
                sub={
                  u.cost == null
                    ? "No price known for this model"
                    : u.unpriced.length
                      ? `Without ${u.unpriced.join(", ")}: no price known`
                      : "From list prices, can differ from your bill"
                }
              />
            </div>
            <table className="tbl">
              <thead>
                <tr>
                  <th>AI</th>
                  <th className="num mid">Calls</th>
                  <th className="num mid">Input</th>
                  <th className="num mid">Output</th>
                  <th className="num mid">Est. cost</th>
                </tr>
              </thead>
              <tbody>
                {u.models.map((x) => (
                  <tr key={`${x.provider}:${x.model}`}>
                    <td>
                      <b>{x.provider}</b>
                      <div className="meta">{x.model}</div>
                    </td>
                    <td className="num mid">{n(x.calls)}</td>
                    <td className="num mid">{tok(x.input)}</td>
                    <td className="num mid">{tok(x.output)}</td>
                    <td className="num mid">{usd(x.cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="note">
              The bot counts these from what Claude and OpenAI report back, so you can compare them with the Usage page of your provider. It includes Test the
              bot and syncing the help center. The cost is an estimate from list prices on 27 Nov 2026, with no discounts, so it isn't a bill.
              {u.since ? ` The first call was counted on ${fmtDay(u.since)}.` : ""}
            </p>
            {sr && (sr.on || sr.calls > 0) && (
              <p className="note">
                Help center search: in {n(sr.calls)} of these calls the AI was asked to understand what a customer typed in the search box
                {sr.errors ? ` (${n(sr.errors)} of them failed)` : ""}. Each question is asked once; after that the search remembers it.{" "}
                {sr.on
                  ? `The limit is ${n(sr.perDay)} new questions a day${sr.fullDays ? `, reached on ${n(sr.fullDays)} ${sr.fullDays === 1 ? "day" : "days"} this month` : ""}. Past the limit the search still works, without the AI.`
                  : "This step is switched off now, so the search works without the AI."}
              </p>
            )}
          </>
        ) : (
          <div className="rows">
            <div className="empty">No AI calls have been counted in {monthLabel(m)} yet. The bot counts them from the moment this was added.</div>
          </div>
        )}
      </section>
    </>
  );
}
