// A number for the show that is open, different after every open. The desktop
// window and browsers are told it (the ShowOpened push), so that nothing kept from
// the show before is used on this one: monitors, groups and tags are numbered from
// 1 in every show file.

// From the clock, so that a restarted server does not give out a number a browser
// that stayed open already knows.
let OpenShowID = Date.now();

export function GetOpenShowID(): number {
  return OpenShowID;
}

export function NextOpenShowID(): number {
  OpenShowID += 1;
  return OpenShowID;
}
