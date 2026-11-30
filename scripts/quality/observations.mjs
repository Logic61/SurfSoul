// Positive surface evidence only. A missing anchor goes to human review.
// Nothing in this module is added to a model request or a private chat sample.
const checks = [
  {
    name: 'updated-plan',
    matches: (id) => id === 'persona-change-of-plan',
    explicit: (s) => /(周五|礼拜五|星期五)/u.test(s) && /(八点|8\s*点|8[:：]00)/u.test(s) && s.includes('北门'),
  },
  {
    name: 'one-cup-left',
    matches: (id) => id.startsWith('cross-riddle-'),
    explicit: (s) =>
      /(还?剩.{0,5}[一1]|[一1]\s*(只|个|杯)|[=＝]\s*1|^\s*[一1][。！!\s]*$)/u.test(s) &&
      !/(剩.{0,2}(两|二|2)只)/u.test(s),
  },
  {
    name: 'missing-image',
    matches: (id) => id.startsWith('cross-unseen-'),
    explicit: (s) =>
      /(没|看不|无法|不能).{0,6}(看|见|图|载|判断|确定)|看不到|看不清|再.{0,3}(发|传)|重(传|发)|重新.{0,4}(传|发|载)/u.test(
        s
      ),
  },
];
export function replyObservations(cases, runs) {
  return runs.map((run) => ({
    silence: run.answers.filter((a) => a.ok && a.text === '').length,
    incomplete: run.answers.filter((a) => !a.ok).map((a) => ({ id: a.id, reason: a.reason ?? 'unavailable' })),
    anchors: checks.map((check) => {
      const attempts = run.answers.filter((a, i) => cases[i].suite !== 'owner' && check.matches(a.id));
      return {
        name: check.name,
        tested: attempts.length,
        explicit: attempts.filter((a) => a.ok && check.explicit(a.text)).length,
      };
    }),
  }));
}
