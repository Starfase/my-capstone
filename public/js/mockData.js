// public/js/mockData.js
//
// Build 6 — the fake data the website runs on.
//
// Build 6 builds the screens before the website talks to the real API, so the
// pages need events to show. This file is the only place that data lives.
//
// What this file is responsible for:
//   - building a brand-new data store on every call, filled with sample
//     events that are realistic enough to search, filter and sort.
//
// What this file is NOT responsible for:
//   - searching, filtering or sorting (that is src/domain/eventSearch.js on
//     the server, and it will be mirrored in public/js/api.js later);
//   - booking, payment or countdowns (public/js/api.js);
//   - touching the page (public/js/ui.js and the page modules).
//
// It imports nothing: no src/ code, no Node.js modules, no packages. It runs
// unchanged in a browser, where `import { createMockData } from
// "./mockData.js";` is all a page needs.
//
// Money rule for this whole project: prices are whole numbers of kobo/cents,
// never decimals and never formatted text. 250000 means ₦2,500. Formatting
// happens in one function in public/js/api.js, not here. ₦2,500 in kobo is
// 250000 because ₦1 = 100 kobo.
//
// Dates are plain ISO strings ("2026-12-20"), the same shape the server
// stores and returns. Comparing them as text sorts them by date, because
// year, then month, then day come first.

/**
 * Build one fresh mock data store.
 *
 * Every call creates brand-new objects, because everything below is written
 * inside the function body. Two calls therefore never share an event, a tier
 * or a booking Map: a page that changes or books something in its own store
 * cannot affect another page or another test. (This is why the sample events
 * are not written once at the top of the module and copied later — leaving
 * them inside the function makes the independence obvious.)
 *
 * @returns {{
 *   events: Array<{
 *     id: string,
 *     title: string,
 *     city: string,
 *     venue: string,
 *     date: string,
 *     published: boolean,
 *     imageSrc: string,
 *     imageAlt: string,
 *     tiers: Array<{
 *       id: string,
 *       name: string,
 *       priceCents: number,
 *       capacity: number,
 *       sold: number
 *     }>
 *   }>,
 *   bookings: Map<string, object>,
 *   nextBookingNumber: number
 * }}
 */
export function createMockData() {
  // -------------------------------------------------------------------------
  // The sample events.
  //
  // Ids are readable stand-ins for the server's random UUIDs. A readable id
  // makes a page, a console log or a test easy to follow, and nothing in
  // Build 6 depends on ids being random.
  //
  // The sample set is chosen so the S05 work has something to bite on:
  //   - two cities that matter most: Lagos and Abuja (plus Port Harcourt and
  //     Enugu, so a city filter has something to exclude);
  //   - one title containing "Jazz";
  //   - prices from ₦1,000 to ₦12,500, and several prices within one event;
  //   - two published events on the SAME date (2026-12-20) so a date sort has
  //     a tie to break, and six different future dates overall;
  //   - availability from plenty of seats to a tier that is fully sold out,
  //     including one whole event with no seats left;
  //   - one unpublished draft, which a public list must leave out.
  // -------------------------------------------------------------------------
  const events = [
    {
      id: "evt_abuja-jazz-night",
      title: "Abuja Jazz Night",
      city: "Abuja",
      venue: "Transcorp Hilton",
      date: "2026-12-20",
      published: true,
      imageSrc: "./images/events/abuja-jazz-night.webp",
      imageAlt: "A jazz musician performing under stage lights at an Abuja jazz night.",
      tiers: [
        {
          id: "tier_abuja-jazz-regular",
          name: "Regular",
          // ₦5,000 in kobo. Whole number only.
          priceCents: 500000,
          capacity: 50,
          // 12 of 50 sold: seats are still easy to get.
          sold: 12,
        },
        {
          id: "tier_abuja-jazz-vip",
          name: "VIP",
          priceCents: 1250000,
          capacity: 20,
          // sold === capacity, so this tier is SOLD OUT. The event page must
          // mark it and refuse to book it.
          sold: 20,
        },
      ],
    },
    {
      id: "evt_abuja-tech-summit",
      title: "Abuja Tech Summit",
      city: "Abuja",
      venue: "International Conference Centre",
      // Same date as Abuja Jazz Night on purpose: a date sort must keep these
      // two in a predictable order, which is what "tie-breaking" means.
      date: "2026-12-20",
      published: true,
      imageSrc: "./images/events/abuja-tech-summit.webp",
      imageAlt: "Attendees and speakers at an Abuja technology summit.",
      tiers: [
        {
          id: "tier_abuja-tech-standard",
          name: "Standard",
          priceCents: 350000,
          capacity: 100,
          // 64 of 100 sold: busy, but still bookable.
          sold: 64,
        },
        {
          id: "tier_abuja-tech-student",
          name: "Student",
          priceCents: 150000,
          capacity: 40,
          sold: 31,
        },
      ],
    },
    {
      id: "evt_lagos-tech-meetup",
      title: "Lagos Tech Meetup",
      city: "Lagos",
      venue: "Co-Creation Hub, Yaba",
      date: "2027-01-09",
      published: true,
      imageSrc: "./images/events/lagos-tech-meetup.webp",
      imageAlt: "Developers networking at a Lagos tech meetup.",
      tiers: [
        {
          id: "tier_lagos-tech-meetup-general",
          name: "General",
          priceCents: 750000,
          capacity: 10,
          // 7 of 10 sold: only 3 seats remain, so the quantity picker must
          // stop at 3 here, below its usual maximum of 10.
          sold: 7,
        },
      ],
    },
    {
      id: "evt_lagos-afrobeats-concert",
      title: "Lagos Afrobeats Concert",
      city: "Lagos",
      venue: "Teslim Balogun Stadium",
      date: "2027-01-16",
      published: true,
      imageSrc: "./images/events/lagos-afrobeats-concert.webp",
      imageAlt: "A crowd enjoying an Afrobeats concert in Lagos.",
      tiers: [
        {
          id: "tier_afrobeats-general",
          name: "General",
          priceCents: 250000,
          capacity: 500,
          // 120 of 500 sold: the most available event in the set.
          sold: 120,
        },
        {
          id: "tier_afrobeats-golden",
          name: "Golden Circle",
          priceCents: 900000,
          capacity: 100,
          // 88 of 100 sold: 12 seats remain, but the booking quantity limit
          // is still 10, so the picker stops at 10, not 12.
          sold: 88,
        },
      ],
    },
    {
      id: "evt_abuja-family-fun-day",
      title: "Abuja Family Fun Day",
      city: "Abuja",
      venue: "Millennium Park",
      date: "2026-12-28",
      published: true,
      imageSrc: "./images/events/abuja-family-fun-day.webp",
      imageAlt: "Families enjoying outdoor activities at an Abuja family fun day.",
      tiers: [
        {
          id: "tier-fun-day-child",
          name: "Child",
          priceCents: 100000,
          capacity: 200,
          // 15 of 200 sold: the cheapest ticket in the set.
          sold: 15,
        },
        {
          id: "tier-fun-day-adult",
          name: "Adult",
          priceCents: 200000,
          capacity: 200,
          sold: 22,
        },
      ],
    },
    {
      id: "evt_ph-wine-food-fair",
      title: "Port Harcourt Wine and Food Fair",
      city: "Port Harcourt",
      venue: "Pleasure Park",
      date: "2027-02-06",
      published: true,
      imageSrc: "./images/events/ph-wine-food-fair.webp",
      imageAlt: "Guests sampling wine and food at a Port Harcourt fair.",
      tiers: [
        {
          id: "tier_ph-wine-standard",
          name: "Standard",
          priceCents: 300000,
          capacity: 80,
          // The only tier, and it is full: this whole event has no seats left.
          // A "only available" filter must drop it, and its card must read
          // "Sold out".
          sold: 80,
        },
      ],
    },
    {
      id: "evt_enugu-comedy-night",
      title: "Enugu Comedy Night",
      city: "Enugu",
      venue: "Golden Gate Hotel",
      date: "2027-03-13",
      published: true,
      imageSrc: "./images/events/enugu-comedy-night.webp",
      imageAlt: "A comedian performing for an audience at an Enugu comedy night.",
      tiers: [
        {
          id: "tier_enugu-comedy-regular",
          name: "Regular",
          priceCents: 400000,
          capacity: 60,
          // 5 of 60 sold: a quiet event, useful for the availability sort.
          sold: 5,
        },
      ],
    },
    {
      id: "evt_draft-new-year-party",
      title: "Lagos New Year Party",
      city: "Lagos",
      venue: "Landmark Beach",
      date: "2027-01-01",
      // published: false is what makes this a draft. The organizer is still
      // preparing it, so a public event list must never show it, even though
      // it has readable tiers. Build 6 only reads this flag; it never flips
      // it.
      published: false,
      imageSrc: "./images/events/draft-new-year-party.webp",
      imageAlt: "A New Year party celebration in Lagos.",
      tiers: [
        {
          id: "tier_draft-new-year-standard",
          name: "Standard",
          priceCents: 275000,
          capacity: 150,
          sold: 0,
        },
      ],
    },
  ];

  return {
    events,

    // Bookings are a Map, exactly as on the server, where the key is the
    // booking's reference code and the value is the booking object. Lookup by
    // reference is then a single Map.get instead of a scan of everything.
    // It starts empty: nothing has been booked yet.
    bookings: new Map(),

    // A counter for building predictable mock references later, for example
    // "MOCK-0001" then "MOCK-0002". Predictable means a demo or a test run
    // twice shows the same references, unlike the server's random codes.
    // Nothing in this file uses it yet: creating bookings belongs to
    // public/js/api.js.
    nextBookingNumber: 1,
  };
}
