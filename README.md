# Photo Share - Self-Hosted Photo Gallery

Secure, self-hosted photo sharing for events, weddings, and parties.

## Features

- Password-protected with session authentication
- Docker deployment ready
- Automatic thumbnails, EXIF extraction, HEIC conversion
- Video support with thumbnail generation
- Bulk download as ZIP
- Duplicate upload detection
- ntfy.sh notifications (optional)
- Responsive design

## Screenshots

### Login Screen
![Login Screen](assets/screenshots/login.png)

### Gallery View
![Gallery View](assets/screenshots/gallery.png)

## Quick Start

```bash
cp .env.example .env
# Edit .env with your settings (see below)
docker-compose up -d
```

Access at `http://localhost:3000`

## Configuration

### Required Settings (.env)

```bash
EVENT_NAME=My_Event
APP_PASSWORD=YourSecurePassword123!
PASSWORD_SALT=<generate-with-crypto>
ALLOWED_ORIGINS=http://localhost:3000
```

**Generate PASSWORD_SALT:**
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Branding (Optional)

```bash
APP_TITLE=Photo Gallery
APP_SUBTITLE=Share your memories
AUTH_TITLE=Photo Gallery
AUTH_SUBTITLE=Enter the password to continue
```

### Styling

Edit `assets/css/style.css` to change colors and fonts. Default: Playfair Display font, indigo theme (#4f46e5).

## Notifications (Optional)

Enable ntfy.sh notifications for uploads:

```bash
NTFY_ENABLED=true
NTFY_SERVER=https://ntfy.sh
NTFY_TOPIC=your_unique_topic
NTFY_TOKEN=<optional-for-protected-topics>
NTFY_PRIORITY=3
```

## Storage

Mount your photo directory in `docker-compose.yml`:

```yaml
volumes:
  - /path/to/photos:/app/uploads
```

## Tech Stack

- Node.js + Express
- Sharp, FFmpeg (image/video processing)
- Docker deployment

## Development

```bash
npm install
cp .env.example .env
npm start
```

Requires: Node.js 20+, FFmpeg

## License

MIT
