# Guest Distribution

Guest Distribution helps OpenRCT2 guests spread across paths, avoid short dead ends, and reach rides and facilities. It can also guide guests through transport rides when a transfer offers a better route.

## Effects

- **Crowd distribution:** Encourages straight movement at three-way and four-way junctions. Guests continue straight when the next tile has eight or fewer guests. With nine or more, they have a 50% chance at three-way junctions and a 30% chance at four-way junctions to compare the available routes and favor a less crowded tile. Staff are excluded from the count.
- **Less circling:** Favors routes outside the guest's five most recently visited tiles and looks ahead up to eight tiles along a single corridor to avoid short dead ends.
- **Destination guidance:** Compares walking routes to suitable rides, shops, and facilities based on guest needs, available money, and ride preferences. Guests with a destination identified from a new pathfinding failure thought receive guidance toward that facility.
- **Transport connections:** Considers transport rides with two or more stations, including routes through intermediate stations. Compares walking distance before and after the ride together with the boarding station's queue size. Transfers are selected when the score is more than 5% lower and saves more than eight points compared with walking.
- **Single-player and multiplayer:** Multiplayer servers calculate the routes and synchronize movement changes with connected players.

Crowd distribution applies when the plugin is not guiding the guest and the guest's pathfinding countdown is zero. Final admission, purchases, boarding, and the station where a guest exits remain controlled by the game.

## Installation

1. Download `guest-distribution-1.0.1.js` from [Releases](https://github.com/UsurperG/Guest-Distribution/releases). You can also download the [installation file directly from this repository](https://github.com/UsurperG/Guest-Distribution/raw/refs/heads/main/Release/guest-distribution-1.0.1.js).
2. Place the file in your OpenRCT2 user data folder's `plugin` directory. On Windows, the default location is `Documents\OpenRCT2\plugin`.
3. Replace any older Guest Distribution file so that only one copy is installed.
4. Restart OpenRCT2 and open your park.

Requires an OpenRCT2 build with the path navigation API (`map.getPathNavigator`). No additional plugins or assets are required.

## Use

Open **Guest Distribution** from the map menu and use **Enable Guest Distribution** to turn it on or off. It is enabled by default.

For multiplayer, install the plugin on the server and reopen the park. Clients receive the server's plugin when joining. The server and players with **Park properties** permission can change the setting.

## License

[GPL-3.0-only](LICENSE)
