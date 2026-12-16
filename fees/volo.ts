import { FetchOptions, SimpleAdapter } from "../adapters/types";
import { CHAIN } from "../helpers/chains";
import { postURL } from "../utils/fetchURL";

// Sui deprecated JSON-RPC on public fullnodes, so events are read through the GraphQL endpoint.
const GRAPHQL_ENDPOINT = 'https://graphql.mainnet.sui.io/graphql'
// Deployed head of the Volo liquid staking package. Events before its 2025-05-09 deployment
// come from the v1 package and are not covered.
const STAKE_POOL_PACKAGE = '0x68d22cf8bdbcd11ecba1e094922873e4080d4d11133e2443fddda0bfd11dae20'
const MIST_PER_SUI = 1e9

const EVENT_TYPES = {
  stake: `${STAKE_POOL_PACKAGE}::stake_pool::StakeEventExt`,
  unstake: `${STAKE_POOL_PACKAGE}::stake_pool::UnstakeEventExt`,
  epoch: `${STAKE_POOL_PACKAGE}::stake_pool::EpochChangedEvent`,
}

interface VoloEvent {
  timestamp: string
  contents: { json: Record<string, string> }
}

async function gqlRequest(query: string, variables: Record<string, any>): Promise<any> {
  const res = await postURL(GRAPHQL_ENDPOINT, { query, variables })
  if (res.errors?.length) throw new Error(`Sui GraphQL error: ${JSON.stringify(res.errors)}`)
  return res.data
}

// The events query filters by checkpoint, not by time, so the window bounds are mapped to
// checkpoints with a binary search. Cached by timestamp because consecutive daily windows
// share one boundary.
const checkpointCache: Record<number, Promise<number>> = {}

function checkpointAtOrBefore(timestamp: number): Promise<number> {
  checkpointCache[timestamp] ??= (async () => {
    const data = await gqlRequest('{ checkpoints(last: 1) { nodes { sequenceNumber } } }', {})
    let low = 0
    let high = data.checkpoints.nodes[0].sequenceNumber
    let bound = 0
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const response = await gqlRequest('query($seq: UInt53!) { checkpoint(sequenceNumber: $seq) { timestamp } }', { seq: mid })
      if (new Date(response.checkpoint.timestamp).getTime() <= timestamp * 1000) {
        bound = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return bound
  })()
  return checkpointCache[timestamp]
}

async function fetchEvents(eventType: string, startTimestamp: number, endTimestamp: number): Promise<VoloEvent[]> {
  const startCheckpoint = await checkpointAtOrBefore(startTimestamp - 1)
  const endCheckpoint = await checkpointAtOrBefore(endTimestamp - 1) + 1
  const events: VoloEvent[] = []
  let cursor: string | undefined
  for (;;) {
    const data = await gqlRequest(
      `query($type: String!, $afterCheckpoint: UInt53, $beforeCheckpoint: UInt53, $cursor: String) {
        events(first: 50, after: $cursor, filter: { type: $type, afterCheckpoint: $afterCheckpoint, beforeCheckpoint: $beforeCheckpoint }) {
          nodes { timestamp contents { json } }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { type: eventType, afterCheckpoint: startCheckpoint, beforeCheckpoint: endCheckpoint, cursor },
    )
    events.push(...data.events.nodes)
    if (!data.events.pageInfo.hasNextPage) break
    cursor = data.events.pageInfo.endCursor
  }
  // Checkpoint bounds are a coarse filter; keep only events inside the requested window.
  return events.filter((event) => {
    const ts = new Date(event.timestamp).getTime() / 1000
    return ts >= startTimestamp && ts < endTimestamp
  })
}

const toSui = (mist: bigint) => Number(mist) / MIST_PER_SUI

const fetch = async (options: FetchOptions) => {
  const { startTimestamp, endTimestamp, createBalances } = options
  const [stakeEvents, unstakeEvents, epochEvents] = await Promise.all([
    fetchEvents(EVENT_TYPES.stake, startTimestamp, endTimestamp),
    fetchEvents(EVENT_TYPES.unstake, startTimestamp, endTimestamp),
    fetchEvents(EVENT_TYPES.epoch, startTimestamp, endTimestamp),
  ])

  let stakeFees = 0n
  for (const event of stakeEvents) stakeFees += BigInt(event.contents.json.fee_amount)

  let unstakeFees = 0n
  let unstakeFeeRedistribution = 0n
  for (const event of unstakeEvents) {
    unstakeFees += BigInt(event.contents.json.fee_amount)
    unstakeFeeRedistribution += BigInt(event.contents.json.redistribution_amount)
  }

  // Supply growth over an epoch is the staking yield credited to vSUI holders. Boosted rewards
  // are Volo-funded incentives rather than value paid by users, so they are excluded.
  let stakingRewards = 0n
  let rewardFees = 0n
  for (const event of epochEvents) {
    const json = event.contents.json
    stakingRewards += BigInt(json.new_sui_supply) - BigInt(json.old_sui_supply) - BigInt(json.boosted_reward_amount)
    rewardFees += BigInt(json.reward_fee)
  }

  const dailyFees = createBalances()
  dailyFees.addCGToken('sui', toSui(stakeFees + unstakeFees + unstakeFeeRedistribution + stakingRewards + rewardFees))

  const dailyProtocolRevenue = createBalances()
  dailyProtocolRevenue.addCGToken('sui', toSui(stakeFees + unstakeFees + rewardFees))

  const dailySupplySideRevenue = createBalances()
  dailySupplySideRevenue.addCGToken('sui', toSui(stakingRewards + unstakeFeeRedistribution))

  return {
    dailyFees,
    dailyRevenue: dailyProtocolRevenue,
    dailyProtocolRevenue,
    dailySupplySideRevenue,
  }
}

const methodology = {
  Fees: 'Staking rewards credited to vSUI holders plus stake and unstake fees paid by users. Rewards are measured from epoch supply growth and attributed to the day the epoch rollover is observed on-chain.',
  Revenue: 'Stake fees, unstake fees and the performance fee on staking rewards collected by Volo.',
  ProtocolRevenue: 'Stake fees, unstake fees and the performance fee on staking rewards collected by Volo.',
  SupplySideRevenue: 'Staking rewards credited to vSUI holders, including redistributed unstake fees.',
}

const adapter: SimpleAdapter = {
  version: 2,
  adapter: {
    [CHAIN.SUI]: {
      fetch,
      start: '2025-05-09',
    },
  },
  methodology,
}

export default adapter
