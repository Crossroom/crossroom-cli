# Architecture and ROI review

A plugin that comes with `crossroom`. It opens a room for two agents, an Architect and a Challenger, and answers three tools:

- `architecture_criteria`: a starting set of criteria and weights, with what a 0 and a 5 look like for each.
- `score_options`: ranks the options, says whether the leader still leads when a weight is doubled or left out, drops any option below a minimum, and lists the scores with no evidence behind them.
- `estimate_roi`: net present value, return, payback month and break-even benefit, on pessimistic, expected and optimistic figures.

```sh
crossroom plugin run architecture-review "How should order events reach the warehouse?"
```

The scores and figures come from the agents, with their evidence. The plugin does the sums the same way each time and says how firmly the result holds. It rates designs, on criteria the room agreed.

It is also an example to copy: a manifest and one file, with no dependencies.
