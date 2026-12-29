const express = require('express');
const axios = require('axios');

const router = express.Router();
const stationNames = { AUS: 'Austin', HUH: 'Hung Hom' };

function timestamp(value) {
  if (typeof value !== 'string') return NaN;
  // The feed supplies Hong Kong civil time. Avoid using the host's local zone.
  const iso = value.replace(' ', 'T');
  return Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : iso + '+08:00');
}

async function station(code, direction) {
  const { data } = await axios.get(
    `https://rt.data.gov.hk/v1/transport/mtr/getSchedule.php?line=TML&sta=${code}`, { timeout: 10000 });
  const rows = data?.data?.[`TML-${code}`]?.[direction];
  const trains = (Array.isArray(rows) ? rows : []).map(row => ({ time: row.time, ms: timestamp(row.time) }))
    .filter(row => Number.isFinite(row.ms)).sort((a, b) => a.ms - b.ms);
  return { now: timestamp(data?.sys_time), trains };
}

function nextTrain(from, to, direction) {
  return async (req, res) => {
    try {
      const [origin, destination] = await Promise.all([station(from, direction), station(to, direction)]);
      const departure = origin.trains.find(train => train.ms >= origin.now);
      if (!departure) {
        return res.status(404).json({ status: 'error', message: `No departing trains from ${stationNames[from]}` });
      }
      const estimate = departure.ms + 5 * 60 * 1000;
      const arrival = destination.trains.filter(train => train.ms > departure.ms)
        .sort((a, b) => Math.abs(a.ms - estimate) - Math.abs(b.ms - estimate))[0];
      if (!arrival) return res.status(404).json({ status: 'error', message: 'No matching trains found' });
      res.json({
        status: 'success',
        data: {
          [from === 'HUH' ? 'departHungHom' : 'departAustin']: departure.time,
          [to === 'AUS' ? 'actualArrivalAtAustin' : 'actualArrivalAtHungHom']: arrival.time,
          timeUntilDeparture: Math.floor((departure.ms - origin.now) / 1000)
        },
        message: `Next train from ${stationNames[from]} to ${stationNames[to]}`
      });
    } catch (error) {
      res.status(500).json({ status: 'error', message: `Failed to fetch MTR schedule: ${error.message}` });
    }
  };
}

router.get('/next-train-to-hh', nextTrain('AUS', 'HUH', 'DOWN'));
router.get('/next-train-to-aus', nextTrain('HUH', 'AUS', 'UP'));
module.exports = router;
