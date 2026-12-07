# Wireless presentation and digital signage

Open **Displays** from the signed-in meetings workspace. On the room screen, open the same QS-VC site's `/display` page in a browser and generate a pairing code. Enter the code in the console and give the screen a name. The code is single-use and expires after ten minutes. The screen keeps its pairing in that browser profile, so use a dedicated profile on a shared or unattended device.

## Present to a room screen

Select an online display and choose **Share screen**. Choose the tab, window or screen in the browser picker. Screen capture requires trusted HTTPS and a compatible browser. The console also offers **Present a photo** on browsers that support canvas capture. The room can enable audio for presentations that include it. Select **Stop sharing** or end sharing from the browser to restore the display's idle mode.

QS-VC uses WebRTC between the presenter and the display. Across networks, configure and verify the deployment's existing TURN service. On an isolated network use the private QS-VC URL and network-reachable private TURN where needed. Test both ends on the intended networks before enabling the feature in a room.

## Publish signage

Set the display's idle mode to **Play signage** and publish an ordered playlist of announcements, images, or videos. Each item has a duration and optional start and end times entered in the operator's local timezone. Images and videos use direct HTTPS URLs that the display can reach. On an offline intranet use a trusted HTTPS media host on that network. The browser plays signage videos muted.

The player retries when its connection drops and continues the last playlist in the open tab where media remains reachable. Refreshing the tab requires access to QS-VC. Removing the display in the console revokes its pairing and deletes its settings and playlist.

## Release

Apply database migration `049_paired_displays.sql` with the normal migration runner, then ship the meeting service and web app together. Ship the matching Cloudflare Worker or web Nginx config where applicable. The `/display` document allows HTTPS image and video sources. Other pages retain the default media policy.
