const express = require('express');
const multer = require('multer');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const sharp = require('sharp');
const fs = require('fs-extra');
const path = require('path');
const exifr = require('exifr');
const archiver = require('archiver');
const crypto = require('crypto'); 
const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const app = express();
const PORT = process.env.PORT || 3000;

// Trust proxy for rate limiting and IP detection
// Configure trusted proxies more securely
const trustProxySetting = process.env.TRUST_PROXY;
if (trustProxySetting) {
    if (trustProxySetting === 'loopback') {
        // Trust only loopback addresses (127.0.0.1, ::1)
        app.set('trust proxy', 'loopback');
    } else if (trustProxySetting.includes(',')) {
        // Trust specific IP addresses/subnets
        app.set('trust proxy', trustProxySetting.split(',').map(ip => ip.trim()));
    } else if (trustProxySetting === '1') {
        // Trust first proxy only (most common reverse proxy setup)
        app.set('trust proxy', 1);
    } else {
        // Default to loopback if not specified properly
        app.set('trust proxy', 'loopback');
    }
} else {
    // Default to false for direct connections
    app.set('trust proxy', false);
}

// External tool binaries (allow override via env for non-standard install paths)
const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
const HEIF_CONVERT_BIN = process.env.HEIF_CONVERT_PATH || 'heif-convert';
const EXIFTOOL_BIN = process.env.EXIFTOOL_PATH || 'exiftool';
// ImageMagick: on Windows typically 'magick' (with subcommand 'convert'); on Linux often 'convert'
const MAGICK_BIN = process.env.MAGICK_PATH || (process.platform === 'win32' ? 'magick' : 'convert');

// Security Configuration
// Build CSP directives dynamically from allowed origins
const allowedOriginsForCSP = process.env.ALLOWED_ORIGINS ?
    process.env.ALLOWED_ORIGINS.split(',').map(origin => origin.trim()) :
    ['http://localhost:3000'];

app.use(helmet({
    crossOriginEmbedderPolicy: false,
    // contentSecurityPolicy: false, // Disabled for development - enable in production
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://db.onlinewebfonts.com"],
            fontSrc: ["'self'", "data:", "https://fonts.gstatic.com", "https://db.onlinewebfonts.com"],
            imgSrc: ["'self'", "data:", "blob:", ...allowedOriginsForCSP],
            mediaSrc: ["'self'", "blob:", ...allowedOriginsForCSP],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            scriptSrcAttr: ["'unsafe-inline'"],
        },
    },
}));

// CORS Configuration
const allowedOrigins = process.env.ALLOWED_ORIGINS ? 
    process.env.ALLOWED_ORIGINS.split(',') : 
    ['http://localhost:3000'];

app.use(cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Session-Token']
}));

// Rate Limiting
const limiter = rateLimit({
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000, // 15 minutes
    max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 100,
    message: { error: 'Too many requests from this IP, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
});

// app.use(limiter); // Global rate limiting is disabled for now

// Authentication rate limiting - configurable via env
const authLimiter = rateLimit({
    windowMs: parseInt(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000, // Default 15 minutes
    max: parseInt(process.env.AUTH_RATE_LIMIT_MAX_ATTEMPTS) || 5, // Default 5 attempts
    message: { 
        error: `Too many authentication attempts. Please try again in ${Math.ceil((parseInt(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000) / 60000)} minutes.` 
    },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true, // Don't count successful attempts
});

// Body parsing middleware
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Storage Configuration
const STORAGE_PATH = process.env.STORAGE_PATH || path.join(__dirname, 'uploads');
const THUMBNAILS_PATH = path.join(STORAGE_PATH, 'thumbnails');
const CACHE_PATH = path.join(__dirname, 'cache');
const ZIP_CACHE_FILE = path.join(CACHE_PATH, 'wedding_photos_cache.zip');
const METADATA_FILE = path.join(STORAGE_PATH, 'photo_metadata.json');
const SESSIONS_FILE = path.join(__dirname, 'sessions.json');

// Ensure storage directories exist
fs.ensureDirSync(STORAGE_PATH);
fs.ensureDirSync(THUMBNAILS_PATH);
fs.ensureDirSync(CACHE_PATH);

// Session Management
const sessions = new Map();

// Load sessions from file on startup
const loadSessions = async () => {
    try {
        if (await fs.pathExists(SESSIONS_FILE)) {
            const data = await fs.readFile(SESSIONS_FILE, 'utf8');
            const sessionData = JSON.parse(data);
            
            // Convert back to Map and clean expired sessions
            const now = Date.now();
            for (const [sessionId, session] of Object.entries(sessionData)) {
                if (session.expiresAt > now) {
                    sessions.set(sessionId, session);
                }
            }
            console.log(`Loaded ${sessions.size} valid sessions`);
        }
    } catch (error) {
        console.error('Error loading sessions:', error);
    }
};

// Save sessions to file
const saveSessions = async () => {
    try {
        const sessionData = Object.fromEntries(sessions.entries());
        await fs.writeFile(SESSIONS_FILE, JSON.stringify(sessionData, null, 2));
    } catch (error) {
        console.error('Error saving sessions:', error);
    }
};

// Clean expired sessions periodically - configurable via env
const cleanupIntervalMs = (parseInt(process.env.SESSION_CLEANUP_INTERVAL_MINUTES) || 60) * 60 * 1000;
setInterval(() => {
    const now = Date.now();
    let cleaned = 0;
    for (const [sessionId, session] of sessions.entries()) {
        if (session.expiresAt <= now) {
            sessions.delete(sessionId);
            cleaned++;
        }
    }
    if (cleaned > 0) {
        console.log(`Cleaned ${cleaned} expired sessions`);
        saveSessions();
    }
}, cleanupIntervalMs);

// Generate secure session token
const generateSessionToken = () => {
    return crypto.randomBytes(32).toString('hex');
};

// Hash password securely
const hashPassword = (password) => {
    // Use a proper salt instead of API_KEY for password hashing
    const salt = process.env.PASSWORD_SALT || crypto.randomBytes(32).toString('hex');
    return crypto.createHash('sha256').update(password + salt).digest('hex');
};

// Verify password
const verifyPassword = (password) => {
    const expectedHash = hashPassword(process.env.APP_PASSWORD || 'changeThisPassword123!');
    const providedHash = hashPassword(password);
    return crypto.timingSafeEqual(Buffer.from(expectedHash), Buffer.from(providedHash));
};

// Session Authentication Middleware
const authenticateSession = (req, res, next) => {
    const sessionToken = req.headers['x-session-token'] || req.cookies?.sessionToken;
    
    if (!sessionToken) {
        return res.status(401).json({ error: 'Unauthorized: No session token' });
    }
    
    const session = sessions.get(sessionToken);
    if (!session || session.expiresAt <= Date.now()) {
        if (session) {
            sessions.delete(sessionToken);
        }
        return res.status(401).json({ error: 'Unauthorized: Invalid or expired session' });
    }
    
    // Enhanced security checks
    const currentIP = req.ip;
    const userAgent = req.get('User-Agent') || '';
    
    // Log IP changes for security monitoring (but don't block)
    if (session.ip !== currentIP) {
        console.log(`Session ${sessionToken.substring(0, 8)}... IP changed: ${session.ip} -> ${currentIP}`);
        // Update IP but continue (mobile users change IPs frequently)
        session.ip = currentIP;
    }
    
    // Optional: Basic fingerprinting check (can be disabled if too strict)
    if (process.env.CHECK_USER_AGENT === 'true' && session.userAgent && session.userAgent !== userAgent) {
        console.warn(`Session ${sessionToken.substring(0, 8)}... User-Agent changed - possible session hijacking`);
        // Log but don't block (browsers/extensions can change User-Agent)
    }
    
    // Extend session expiry on use - configurable via env
    const sessionDurationMs = (parseInt(process.env.SESSION_DURATION_HOURS) || 24) * 60 * 60 * 1000;
    session.expiresAt = Date.now() + sessionDurationMs;
    session.lastActivity = Date.now();
    req.session = session;
    
    next();
};

// Primary authentication middleware - session-based only
const authenticate = authenticateSession;

// EXIF extraction and filename generation
const extractCaptureTime = async (filePath) => {
    try {
        const exifData = await exifr.parse(filePath, {
            pick: ['DateTimeOriginal', 'CreateDate', 'DateTime', 'MediaCreateDate']
        });
        
        // Try different EXIF date fields in order of preference
        const captureDate = exifData?.DateTimeOriginal || 
                           exifData?.CreateDate || 
                           exifData?.DateTime || 
                           exifData?.MediaCreateDate;
        
        if (captureDate && captureDate instanceof Date) {
            return captureDate;
        }
        
        // If EXIF date is a string, try to parse it
        if (typeof captureDate === 'string') {
            const parsedDate = new Date(captureDate.replace(/:(\d{2}):(\d{2})$/, ' $1:$2'));
            if (!isNaN(parsedDate.getTime())) {
                return parsedDate;
            }
        }
    } catch (error) {
        console.log('EXIF extraction failed:', error.message);
    }
    
    // Try ffprobe for video files to get creation_time
    try {
        const ext = path.extname(filePath).toLowerCase();
        const videoExts = new Set(['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm']);
        if (videoExts.has(ext)) {
            const { execFile } = require('child_process');
            const util = require('util');
            const execFileAsync = util.promisify(execFile);
            const args = ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath];
            try {
                const { stdout } = await execFileAsync('ffprobe', args, { windowsHide: true });
                const info = JSON.parse(stdout || '{}');
                const fmtTags = info?.format?.tags || {};
                const streams = Array.isArray(info?.streams) ? info.streams : [];
                const streamTags = streams.length ? (streams[0].tags || {}) : {};
                const creation = fmtTags.creation_time || streamTags.creation_time;
                if (creation) {
                    const parsed = new Date(creation);
                    if (!isNaN(parsed.getTime())) return parsed;
                }
            } catch (ffErr) {
                // ffprobe not available or failed; continue to filesystem fallback
            }
        }
    } catch {}
    
    // Fallback to file modification time or current time
    try {
        const stats = await fs.stat(filePath);
        return stats.birthtime || stats.mtime;
    } catch {
        return new Date();
    }
};

const generateEventFilename = (captureDate, originalExtension, uniqueId, uploaderName = 'Unknown') => {
    const year = captureDate.getFullYear();
    const month = String(captureDate.getMonth() + 1).padStart(2, '0');
    const day = String(captureDate.getDate()).padStart(2, '0');
    const hours = String(captureDate.getHours()).padStart(2, '0');
    const minutes = String(captureDate.getMinutes()).padStart(2, '0');
    const seconds = String(captureDate.getSeconds()).padStart(2, '0');

    const dateTimeStr = `${year}-${month}-${day}_${hours}-${minutes}-${seconds}`;
    const shortId = uniqueId.substring(0, 5).toUpperCase();

    // Clean uploader name for filename (remove spaces, special characters)
    const cleanUploaderName = uploaderName.replace(/[^a-zA-Z0-9]/g, '').substring(0, 20);

    // Use configurable event name for filename
    const eventName = process.env.EVENT_NAME || 'Event';
    const cleanEventName = eventName.replace(/[^a-zA-Z0-9-]/g, '_');

    return `${dateTimeStr}_${cleanEventName}_${cleanUploaderName}_${shortId}${originalExtension}`;
};

// ntfy.sh notification helper
async function sendNtfyNotification(title, message, tags = [], priority = 3) {
    // Check if notifications are enabled
    if (process.env.NTFY_ENABLED !== 'true') {
        return;
    }

    const ntfyServer = process.env.NTFY_SERVER || 'https://ntfy.sh';
    const ntfyTopic = process.env.NTFY_TOPIC;
    
    if (!ntfyTopic) {
        console.log('ntfy notifications enabled but NTFY_TOPIC not configured');
        return;
    }

    try {
        const headers = {
            'Content-Type': 'text/plain; charset=utf-8',
            'Title': title,
            'Priority': String(priority || process.env.NTFY_PRIORITY || '3'),
        };

        if (tags && tags.length > 0) {
            headers['Tags'] = tags.join(',');
        }

        if (process.env.NTFY_TOKEN) {
            headers['Authorization'] = `Bearer ${process.env.NTFY_TOKEN}`;
        }

        const response = await fetch(`${ntfyServer}/${ntfyTopic}`, {
            method: 'POST',
            headers: headers,
            body: message
        });

        if (!response.ok) {
            console.error(`ntfy notification failed: ${response.status} ${response.statusText}`);
        }
    } catch (error) {
        console.error('Error sending ntfy notification:', error.message);
    }
}

// File validation
const allowedExtensions = process.env.ALLOWED_EXTENSIONS ? 
    process.env.ALLOWED_EXTENSIONS.split(',') : 
    ['jpg', 'jpeg', 'png', 'gif', 'heic', 'heif', 'mp4', 'mov', 'avi'];

const fileFilter = (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase().slice(1);
    if (allowedExtensions.includes(ext)) {
        cb(null, true);
    } else {
        cb(new Error(`File type .${ext} not allowed. Allowed types: ${allowedExtensions.join(', ')}`), false);
    }
};

// Photo Metadata Management
async function loadPhotoMetadata() {
    try {
        if (await fs.pathExists(METADATA_FILE)) {
            const data = await fs.readFile(METADATA_FILE, 'utf8');
            return JSON.parse(data);
        }
        return {};
    } catch (error) {
        console.error('Error loading photo metadata:', error);
        return {};
    }
}

async function savePhotoMetadata(metadata) {
    try {
        await fs.writeFile(METADATA_FILE, JSON.stringify(metadata, null, 2));
    } catch (error) {
        console.error('Error saving photo metadata:', error);
    }
}

async function addPhotoMetadata(filename, data) {
    const metadata = await loadPhotoMetadata();
    metadata[filename] = {
        ...metadata[filename],
        ...data,
        lastUpdated: new Date().toISOString()
    };
    await savePhotoMetadata(metadata);
}

async function getPhotoMetadata(filename) {
    const metadata = await loadPhotoMetadata();
    return metadata[filename] || {};
}

async function removePhotoMetadata(filename) {
    const metadata = await loadPhotoMetadata();
    delete metadata[filename];
    await savePhotoMetadata(metadata);
}

// ZIP Cache Management
let cacheLastUpdated = null;

// Check if ZIP cache is valid (exists and up-to-date)
async function isZipCacheValid() {
    try {
        if (!await fs.pathExists(ZIP_CACHE_FILE)) {
            console.log('ZIP cache does not exist');
            return false;
        }

        // Get cache file stats
        const cacheStats = await fs.stat(ZIP_CACHE_FILE);
        const cacheModified = cacheStats.mtime;

        // Check if any photo files are newer than the cache
        const files = await fs.readdir(STORAGE_PATH);
        const photoFiles = files.filter(file => {
            const ext = path.extname(file).toLowerCase().slice(1);
            return allowedExtensions.includes(ext) && !file.startsWith('.');
        });

        for (const file of photoFiles) {
            const filePath = path.join(STORAGE_PATH, file);
            if (await fs.pathExists(filePath)) {
                const fileStats = await fs.stat(filePath);
                if (fileStats.mtime > cacheModified) {
                    console.log(`ZIP cache outdated: ${file} is newer than cache`);
                    return false;
                }
            }
        }

        console.log('ZIP cache is valid');
        return true;
    } catch (error) {
        console.error('Error checking ZIP cache validity:', error);
        return false;
    }
}

// Generate fresh ZIP cache
async function generateZipCache() {
    try {
        console.log('Generating fresh ZIP cache...');
        
        // Read all photo files from storage directory
        const files = await fs.readdir(STORAGE_PATH);
        const photoFiles = files.filter(file => {
            const ext = path.extname(file).toLowerCase().slice(1);
            return allowedExtensions.includes(ext) && !file.startsWith('.');
        });

        if (photoFiles.length === 0) {
            console.log('No photos to cache');
            // Remove cache file if it exists
            if (await fs.pathExists(ZIP_CACHE_FILE)) {
                await fs.remove(ZIP_CACHE_FILE);
            }
            return false;
        }

        // Create temporary file for the new ZIP
        const tempZipFile = ZIP_CACHE_FILE + '.tmp';
        
        // Create write stream to temporary file
        const output = fs.createWriteStream(tempZipFile);
        
        // Create archiver instance
        const archive = archiver('zip', {
            zlib: { level: 6 } // Compression level (0-9, 6 is good balance)
        });

        // Handle archiver events
        archive.on('error', (err) => {
            console.error('Archive error during cache generation:', err);
            throw err;
        });

        archive.on('warning', (err) => {
            if (err.code === 'ENOENT') {
                console.warn('Archive warning during cache generation:', err);
            } else {
                throw err;
            }
        });

        // Pipe archive data to file
        archive.pipe(output);

        // Add files to archive
        let filesAdded = 0;
        for (const file of photoFiles) {
            const filePath = path.join(STORAGE_PATH, file);
            
            try {
                if (await fs.pathExists(filePath)) {
                    // Use original filename but ensure it's safe for ZIP
                    const safeName = file.replace(/[<>:"/\\|?*]/g, '_');
                    archive.file(filePath, { name: safeName });
                    filesAdded++;
                    console.log(`Added to cache ${filesAdded}/${photoFiles.length}: ${file}`);
                }
            } catch (err) {
                console.warn(`Skipping file ${file} during cache generation:`, err.message);
            }
        }

        if (filesAdded === 0) {
            archive.destroy();
            output.close();
            await fs.remove(tempZipFile);
            console.log('No valid photos found for cache');
            return false;
        }

        // Finalize the archive
        await archive.finalize();

        // Wait for the write stream to finish
        await new Promise((resolve, reject) => {
            output.on('close', resolve);
            output.on('error', reject);
        });

        // Replace old cache with new cache atomically
        await fs.move(tempZipFile, ZIP_CACHE_FILE, { overwrite: true });
        
        cacheLastUpdated = new Date();
        console.log(`ZIP cache generated successfully with ${filesAdded} files`);
        
        return true;
        
    } catch (error) {
        console.error('Error generating ZIP cache:', error);
        
        // Cleanup temporary file if it exists
        const tempZipFile = ZIP_CACHE_FILE + '.tmp';
        if (await fs.pathExists(tempZipFile)) {
            await fs.remove(tempZipFile);
        }
        
        return false;
    }
}

// Invalidate and regenerate ZIP cache
async function refreshZipCache() {
    try {
        console.log('Refreshing ZIP cache...');
        
        // Remove old cache file
        if (await fs.pathExists(ZIP_CACHE_FILE)) {
            await fs.remove(ZIP_CACHE_FILE);
        }
        
        // Generate new cache
        return await generateZipCache();
    } catch (error) {
        console.error('Error refreshing ZIP cache:', error);
        return false;
    }
}

// Multer configuration for file uploads (temporary naming)
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, STORAGE_PATH);
    },
    filename: (req, file, cb) => {
        const uniqueId = uuidv4();
        const ext = path.extname(file.originalname);
        const tempFilename = `temp_${Date.now()}-${uniqueId}${ext}`;
        cb(null, tempFilename);
    }
});

const upload = multer({
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: parseInt(process.env.UPLOAD_MAX_SIZE?.replace('MB', '')) * 1024 * 1024 || 50 * 1024 * 1024, // 50MB default
        files: parseInt(process.env.MAX_FILES_PER_UPLOAD) || 10
    }
});

// Utility function to validate and convert HEIC/HEIF to JPEG and return new filename
const convertHeicToJpeg = async (filePath, originalFilename) => {
    const ext = path.extname(originalFilename).toLowerCase();
    if (!['.heic', '.heif'].includes(ext)) return originalFilename;

    const newFilename = originalFilename.replace(/\.(heic|heif)$/i, '.jpg');
    const newFilePath = path.join(STORAGE_PATH, newFilename);
    
    // Check file size and basic validity first (soft validation to not block fallbacks)
    try {
        const stats = await fs.stat(filePath);
        if (stats.size === 0) {
            console.error(`HEIC/HEIF file is empty: ${originalFilename}`);
            // Let the caller treat this as failed by returning the original filename
            return originalFilename;
        }
        if (stats.size > 100 * 1024 * 1024) { // 100MB limit for HEIC
            console.error(`HEIC/HEIF file too large: ${originalFilename} (${(stats.size/1024/1024).toFixed(1)}MB)`);
            return originalFilename;
        }

        // Read initial bytes to heuristically check for HEIC signature
        // Note: fs.readFile ignores start/end, so this reads full file; acceptable for small files.
        const buffer = await fs.readFile(filePath);
        const hasFtyp = buffer.includes(Buffer.from('ftyp'));
        const hasBrand = buffer.includes(Buffer.from('heic')) || buffer.includes(Buffer.from('mif1'));
        if (!hasFtyp || !hasBrand) {
            console.warn(`HEIC/HEIF signature not detected for ${originalFilename}; proceeding with fallbacks anyway`);
        } else {
            console.log(`Processing HEIC/HEIF file: ${originalFilename} (${(stats.size/1024/1024).toFixed(1)}MB)`);
        }
    } catch (validationError) {
        console.warn(`HEIC/HEIF validation read issue for ${originalFilename}: ${validationError.message}. Proceeding with fallbacks.`);
    }
    
    // Attempt with sharp first (most reliable for valid files)
    try {
        // Auto-rotate based on EXIF Orientation to ensure correct orientation
        await sharp(filePath).rotate().jpeg({ quality: 90 }).toFile(newFilePath);
        await fs.remove(filePath);
        console.log(`Successfully converted HEIC/HEIF with Sharp: ${originalFilename} -> ${newFilename}`);
        return newFilename;
    } catch (error) {
        console.error(`Sharp conversion failed for ${originalFilename}:`, error.message);
    }

    // Fallback: try ffmpeg if available
    try {
        // -frames:v 1 ensures a single frame extracted as JPEG for still images
        // Try to hint format as HEIF explicitly (-f heif). If unsupported, ffmpeg will still error and we'll fall back.
        await execFileAsync(FFMPEG_BIN, ['-y', '-f', 'heif', '-i', filePath, '-frames:v', '1', '-q:v', '2', newFilePath], { timeout: 20000 });
        await fs.remove(filePath);
        console.log(`Converted HEIC/HEIF using ffmpeg: ${originalFilename} -> ${newFilename}`);
        return newFilename;
    } catch (ffErr) {
        console.error(`FFmpeg fallback failed for ${originalFilename}:`, ffErr.message || ffErr);
    }

    // Fallback: try heif-convert (libheif) if available
    try {
        await execFileAsync(HEIF_CONVERT_BIN, [filePath, newFilePath], { timeout: 20000 });
        await fs.remove(filePath);
        console.log(`Converted HEIC/HEIF using heif-convert: ${originalFilename} -> ${newFilename}`);
        return newFilename;
    } catch (hcErr) {
        console.error(`heif-convert fallback failed for ${originalFilename}:`, hcErr.message || hcErr);
    }

    // Fallback: try ImageMagick (requires HEIC delegate via libheif)
    try {
        const inputFirstFrame = `${filePath}[0]`;
        if (MAGICK_BIN.toLowerCase().includes('magick')) {
            // 'magick convert input[0] output.jpg'
            await execFileAsync(MAGICK_BIN, ['convert', inputFirstFrame, newFilePath], { timeout: 20000 });
        } else {
            // 'convert input[0] output.jpg'
            await execFileAsync(MAGICK_BIN, [inputFirstFrame, newFilePath], { timeout: 20000 });
        }
        await fs.remove(filePath);
        console.log(`Converted HEIC/HEIF using ImageMagick: ${originalFilename} -> ${newFilename}`);
        return newFilename;
    } catch (imErr) {
        console.error(`ImageMagick fallback failed for ${originalFilename}:`, imErr.message || imErr);
    }

    // Fallback: try extracting embedded preview with exiftool (often works with problematic HEIC/HEIF)
    // Try common tags first, then fall back to numbered item streams (Item0..Item9)
    try {
        const commonTags = ['-PreviewImage', '-JpgFromRaw', '-ThumbnailImage', '-PreviewPNG'];
        const tryTags = [...commonTags];

        // Helper to test buffer signatures
        const isJpeg = (buf) => buf && buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
        const isPng = (buf) =>
            buf && buf.length > 8 &&
            buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
            buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A;

        // First try named tags
        for (const tag of tryTags) {
            try {
                const { stdout } = await execFileAsync(
                    EXIFTOOL_BIN,
                    ['-b', tag, filePath],
                    { timeout: 20000, maxBuffer: 50 * 1024 * 1024, encoding: 'buffer' }
                );
                if (stdout && stdout.length > 0) {
                    let outBuf = stdout;
                    if (isJpeg(outBuf)) {
                        await fs.writeFile(newFilePath, outBuf);
                        await fs.remove(filePath);
                        console.log(`Extracted embedded JPEG using exiftool (${tag}) for ${originalFilename} -> ${newFilename}`);
                        return newFilename;
                    } else if (isPng(outBuf)) {
                        // Convert PNG preview to JPEG for consistency
                        await sharp(outBuf).jpeg({ quality: 90 }).toFile(newFilePath);
                        await fs.remove(filePath);
                        console.log(`Extracted embedded PNG and converted to JPEG using exiftool (${tag}) for ${originalFilename} -> ${newFilename}`);
                        return newFilename;
                    }
                }
            } catch (exErr) {
                // Try next tag
            }
        }

        // Then try numbered items; only accept if they look like JPEG/PNG
        for (let i = 0; i < 10; i++) {
            const itemTag = `-Item${i}`;
            try {
                const { stdout } = await execFileAsync(
                    EXIFTOOL_BIN,
                    ['-b', itemTag, filePath],
                    { timeout: 20000, maxBuffer: 50 * 1024 * 1024, encoding: 'buffer' }
                );
                if (stdout && stdout.length > 0) {
                    let outBuf = stdout;
                    if (isJpeg(outBuf)) {
                        await fs.writeFile(newFilePath, outBuf);
                        await fs.remove(filePath);
                        console.log(`Extracted embedded JPEG using exiftool (${itemTag}) for ${originalFilename} -> ${newFilename}`);
                        return newFilename;
                    } else if (isPng(outBuf)) {
                        await sharp(outBuf).jpeg({ quality: 90 }).toFile(newFilePath);
                        await fs.remove(filePath);
                        console.log(`Extracted embedded PNG and converted to JPEG using exiftool (${itemTag}) for ${originalFilename} -> ${newFilename}`);
                        return newFilename;
                    }
                }
            } catch (exNumErr) {
                // Try next numbered item
            }
        }
    } catch (exAllErr) {
        console.error(`exiftool fallback failed for ${originalFilename}:`, exAllErr.message || exAllErr);
    }

    // If all conversions failed, keep original file
    return originalFilename;
};

// Utility function to create thumbnails
const createThumbnail = async (filePath, filename) => {
    try {
        const ext = path.extname(filename).toLowerCase();
        const thumbnailPath = path.join(THUMBNAILS_PATH, filename);
        
        // If file is HEIC/HEIF but a converted JPEG exists, prefer that for thumbnail
        let sourcePath = filePath;
        let thumbFilename = filename;
        if ([".heic", ".heif"].includes(ext)) {
            const jpgCandidate = filename.replace(/\.(heic|heif)$/i, '.jpg');
            const jpgPath = path.join(STORAGE_PATH, jpgCandidate);
            if (await fs.pathExists(jpgPath)) {
                sourcePath = jpgPath;
                thumbFilename = jpgCandidate;
            }
        }

        // Handle image thumbnails
        if ([".jpg", ".jpeg", ".png", ".gif"].includes(path.extname(thumbFilename).toLowerCase())) {
            await sharp(sourcePath)
                // Respect EXIF Orientation so thumbnails appear correctly
                .rotate()
                .resize(parseInt(process.env.THUMBNAIL_SIZE) || 300, parseInt(process.env.THUMBNAIL_SIZE) || 300, {
                    fit: 'cover',
                    position: 'center'
                })
                .jpeg({ quality: 80 })
                .toFile(thumbnailPath);
            return true;
        }
        
        // Handle video thumbnails
        if ([".mp4", ".mov", ".avi"].includes(ext)) {
            try {
                // Generate video thumbnail as JPEG image using FFmpeg
                const thumbnailJpgPath = thumbnailPath.replace(ext, '.jpg');
                
                await execFileAsync(FFMPEG_BIN, [
                    '-i', sourcePath,
                    '-ss', '00:00:01', // Start at 1 second
                    '-vframes', '1', // Extract 1 frame
                    '-vf', `scale=${parseInt(process.env.THUMBNAIL_SIZE) || 300}:${parseInt(process.env.THUMBNAIL_SIZE) || 300}:force_original_aspect_ratio=increase,crop=${parseInt(process.env.THUMBNAIL_SIZE) || 300}:${parseInt(process.env.THUMBNAIL_SIZE) || 300}`, // Scale and crop to square
                    '-f', 'image2', // Force image output format
                    '-q:v', '2', // High quality
                    '-y', // Overwrite output file
                    thumbnailJpgPath // Output as .jpg file
                ], { timeout: 30000 });
                console.log(`Created video thumbnail: ${filename} -> ${path.basename(thumbnailJpgPath)}`);
                return true;
            } catch (ffmpegError) {
                console.error(`FFmpeg thumbnail generation failed for ${filename}:`, ffmpegError.message);
                return false;
            }
        }
        
        return false;
    } catch (error) {
        console.error('Error creating thumbnail:', error);
        return false;
    }
};

// Utility function to regenerate missing thumbnails
const regenerateMissingThumbnails = async () => {
    try {
        console.log('Checking for missing video thumbnails...');
        const files = await fs.readdir(STORAGE_PATH);
        let generated = 0;
        
        for (const filename of files) {
            const ext = path.extname(filename).toLowerCase();
            if (['.mp4', '.mov', '.avi'].includes(ext)) {
                // For videos, check for .jpg thumbnail
                const thumbnailFilename = filename.replace(ext, '.jpg');
                const thumbnailPath = path.join(THUMBNAILS_PATH, thumbnailFilename);
                if (!await fs.pathExists(thumbnailPath)) {
                    console.log(`Generating missing thumbnail for: ${filename}`);
                    const filePath = path.join(STORAGE_PATH, filename);
                    const success = await createThumbnail(filePath, filename);
                    if (success) generated++;
                }
            }
        }
        
        console.log(`Generated ${generated} missing video thumbnails`);
        return generated;
    } catch (error) {
        console.error('Error regenerating thumbnails:', error);
        return 0;
    }
};

// Routes

// Health check
app.get('/api/health', (req, res) => {
    res.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        storage: fs.existsSync(STORAGE_PATH) ? 'accessible' : 'error'
    });
});

// Public configuration endpoint (no auth required)
// Returns branding configuration for the frontend
app.get('/api/config', (req, res) => {
    res.json({
        // Branding text only - all styling is in CSS
        appTitle: process.env.APP_TITLE || 'Photo Gallery',
        appSubtitle: process.env.APP_SUBTITLE || 'Share your memories',
        authTitle: process.env.AUTH_TITLE || process.env.APP_TITLE || 'Photo Gallery',
        authSubtitle: process.env.AUTH_SUBTITLE || 'Enter the password to continue',

        // Event name for downloads
        eventName: process.env.EVENT_NAME || 'Photos'
    });
});

// Regenerate missing video thumbnails (admin endpoint)
app.post('/api/admin/regenerate-thumbnails', authenticate, async (req, res) => {
    try {
        console.log('Manual thumbnail regeneration requested');
        const count = await regenerateMissingThumbnails();
        res.json({ 
            success: true, 
            message: `Generated ${count} missing video thumbnails`,
            count 
        });
    } catch (error) {
        console.error('Error in thumbnail regeneration endpoint:', error);
        res.status(500).json({ error: 'Failed to regenerate thumbnails' });
    }
});

// Get all photos
app.get('/api/photos', authenticate, async (req, res) => {
    try {
        const files = await fs.readdir(STORAGE_PATH);
        const photoFiles = files.filter(file => {
            const ext = path.extname(file).toLowerCase().slice(1);
            return allowedExtensions.includes(ext) && !file.startsWith('.');
        });

        const photos = await Promise.all(photoFiles.map(async (file) => {
            const filePath = path.join(STORAGE_PATH, file);
            const stats = await fs.stat(filePath);
            const ext = path.extname(file).toLowerCase();
            
            // Get metadata for this photo
            const metadata = await getPhotoMetadata(file);
            
            // For videos, check for .jpg thumbnail; for images, check for same filename
            const isVideo = ['.mp4', '.mov', '.avi'].includes(ext);
            const thumbnailFilename = isVideo ? file.replace(ext, '.jpg') : file;
            const hasThumbnail = await fs.pathExists(path.join(THUMBNAILS_PATH, thumbnailFilename));
            
            return {
                id: file,
                filename: file,
                originalName: file,
                size: stats.size,
                uploadTime: metadata.uploadTime || stats.birthtime,
                type: isVideo ? 'video' : 'image',
                hasThumbnail: hasThumbnail,
                uploadedBy: metadata.uploadedBy || 'Unknown',
                captureTime: metadata.captureTime
            };
        }));

        // Sort by upload time (newest first)
        photos.sort((a, b) => new Date(b.uploadTime) - new Date(a.uploadTime));

        res.json({ photos, count: photos.length });
    } catch (error) {
        console.error('Error fetching photos:', error);
        res.status(500).json({ error: 'Failed to fetch photos' });
    }
});

// Upload photos
app.post('/api/upload', 
    authenticate,
    upload.array('photos', parseInt(process.env.MAX_FILES_PER_UPLOAD) || 10),
    [
        body('description').optional().isLength({ max: 500 }).trim().escape()
    ],
    async (req, res) => {
        try {
            // Validate request
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({ error: 'Validation failed', details: errors.array() });
            }

            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No files uploaded' });
            }
            
            // Get uploader name from session
            const uploaderName = req.session?.userName || req.body.uploaderName || 'Anonymous';
            console.log(`Upload request from: ${uploaderName}`);

            const uploadedFiles = [];
            const failedFiles = [];
            
            // Load existing metadata once for duplicate detection
            const existingMetadata = await loadPhotoMetadata();

            // Process each uploaded file
            for (const file of req.files) {
                try {
                    const uniqueId = uuidv4();
                    const originalExt = path.extname(file.originalname);
                    
                    // Extract capture time from EXIF data
                    const captureTime = await extractCaptureTime(file.path);
                    const captureISO = captureTime ? new Date(captureTime).toISOString() : null;

                    // Duplicate detection by (originalName, captureTime, size)
                    const isDuplicate = captureISO ? Object.values(existingMetadata).some(entry => {
                        const entryCapture = entry.originalCaptureTime || entry.captureTime;
                        return entry.originalName === file.originalname &&
                               entry.originalSize === file.size &&
                               entryCapture === captureISO;
                    }) : false;

                    if (isDuplicate) {
                        // Remove temp file and skip processing
                        try { await fs.remove(file.path); } catch {}
                        failedFiles.push({ original: file.originalname, reason: 'Duplicate upload detected' });
                        continue;
                    }
                    
                    // Generate new filename with capture time and uploader name
                    const newFilename = generateEventFilename(captureTime, originalExt, uniqueId, uploaderName);
                    const newFilePath = path.join(STORAGE_PATH, newFilename);
                    
                    // Rename the temporary file to the new filename
                    await fs.move(file.path, newFilePath);
                    
                    // Convert HEIC to JPEG if needed
                    const finalFilename = await convertHeicToJpeg(newFilePath, newFilename);
                    const finalExt = path.extname(finalFilename).toLowerCase();

                    // If conversion failed and file remains HEIC/HEIF, skip this file as most browsers cannot display it
                    if (['.heic', '.heif'].includes(finalExt)) {
                        failedFiles.push({ original: file.originalname, reason: 'HEIC/HEIF conversion failed' });
                        // Remove the unconverted file to avoid unusable files lingering
                        try { await fs.remove(path.join(STORAGE_PATH, finalFilename)); } catch {}
                        continue; // proceed with next file
                    }
                    const finalFilePath = path.join(STORAGE_PATH, finalFilename);
                    
                    // Create thumbnail for images with final filename
                    const hasThumbnail = await createThumbnail(finalFilePath, finalFilename);

                    uploadedFiles.push({
                        id: finalFilename,
                        filename: finalFilename,
                        originalName: finalFilename,
                        size: file.size,
                        type: file.mimetype.startsWith('video/') ? 'video' : 'image',
                        hasThumbnail,
                        captureTime: captureTime,
                        uploadTime: new Date(),
                        uploadedBy: uploaderName
                    });
                    
                    // Save metadata for this photo
                    await addPhotoMetadata(finalFilename, {
                        uploadedBy: uploaderName,
                        captureTime: captureTime,
                        uploadTime: new Date().toISOString(),
                        originalName: file.originalname,
                        originalSize: file.size,
                        ...(captureISO ? { originalCaptureTime: captureISO } : {})
                    });
                    // Update in-memory metadata to catch duplicates within the same batch
                    existingMetadata[finalFilename] = {
                        ...(existingMetadata[finalFilename] || {}),
                        uploadedBy: uploaderName,
                        captureTime: captureTime,
                        uploadTime: new Date().toISOString(),
                        originalName: file.originalname,
                        originalSize: file.size,
                        ...(captureISO ? { originalCaptureTime: captureISO } : {})
                    };
                    
                    console.log(`File processed: ${file.filename} -> ${finalFilename}`);
                } catch (error) {
                    console.error(`Error processing file ${file.filename}:`, error);
                    // If renaming fails, keep the original temp file
                    try {
                        const hasThumbnail = await createThumbnail(file.path, file.filename);
                        uploadedFiles.push({
                            id: file.filename,
                            filename: file.filename,
                            originalName: file.filename,
                            size: file.size,
                            type: file.mimetype.startsWith('video/') ? 'video' : 'image',
                            hasThumbnail,
                            uploadTime: new Date(),
                            uploadedBy: uploaderName
                        });
                        
                        // Save metadata for this photo
                        await addPhotoMetadata(file.filename, {
                            uploadedBy: uploaderName,
                            uploadTime: new Date().toISOString(),
                            originalName: file.originalname,
                            originalSize: file.size
                        });
                    } catch (fallbackError) {
                        console.error(`Fallback processing failed for ${file.filename}:`, fallbackError);
                    }
                }
            }

            // Count duplicates skipped for clearer user feedback
            const duplicatesSkipped = failedFiles.filter(f => f.reason === 'Duplicate upload detected').length;

            res.json({ 
                message: `Successfully uploaded ${uploadedFiles.length} file(s)`
                    + (duplicatesSkipped ? `, ${duplicatesSkipped} duplicate(s) skipped` : '')
                    + ((failedFiles.length && failedFiles.length !== duplicatesSkipped) ? `, ${failedFiles.length - duplicatesSkipped} failed` : ''),
                duplicatesSkipped,
                files: uploadedFiles,
                failed: failedFiles
            });
            
            // Send ntfy notification for successful uploads
            if (uploadedFiles.length > 0) {
                const imageCount = uploadedFiles.filter(f => f.type === 'image').length;
                const videoCount = uploadedFiles.filter(f => f.type === 'video').length;
                
                let mediaDescription = [];
                if (imageCount > 0) mediaDescription.push(`${imageCount} photo${imageCount > 1 ? 's' : ''}`);
                if (videoCount > 0) mediaDescription.push(`${videoCount} video${videoCount > 1 ? 's' : ''}`);
                
                const eventName = process.env.EVENT_NAME || 'Photo Gallery';
                const title = `📸 New Upload - ${eventName}`;
                const message = `${uploaderName} uploaded ${mediaDescription.join(' and ')}`;
                
                setImmediate(() => {
                    sendNtfyNotification(title, message, ['camera', 'upload'], 3).catch(err => {
                        console.error('Error sending ntfy notification:', err);
                    });
                });
            }
            
            // Refresh ZIP cache in background after successful upload
            if (uploadedFiles.length > 0) {
                setImmediate(() => {
                    refreshZipCache().catch(err => {
                        console.error('Error refreshing ZIP cache after upload:', err);
                    });
                });
            }

        } catch (error) {
            console.error('Upload error:', error);
            res.status(500).json({ error: 'Upload failed' });
        }
    }
);

// Serve photo files
app.get('/api/photos/:filename', authenticate, (req, res) => {
    const filename = req.params.filename;
    const filePath = path.join(STORAGE_PATH, filename);

    // Security check: prevent directory traversal
    if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
        return res.status(400).json({ error: 'Invalid filename' });
    }

    if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found' });
    }

    res.sendFile(filePath);
});

// Serve thumbnail files
app.get('/api/thumbnails/:filename', authenticate, (req, res) => {
    const filename = req.params.filename;
    
    // Security check: prevent directory traversal
    if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
        return res.status(400).json({ error: 'Invalid filename' });
    }

    // For video files, look for .jpg thumbnail; for images, use same filename
    const ext = path.extname(filename).toLowerCase();
    const isVideo = ['.mp4', '.mov', '.avi'].includes(ext);
    const thumbnailFilename = isVideo ? filename.replace(ext, '.jpg') : filename;
    const thumbnailPath = path.join(THUMBNAILS_PATH, thumbnailFilename);

    if (!fs.existsSync(thumbnailPath)) {
        return res.status(404).json({ error: 'Thumbnail not found' });
    }

    res.sendFile(thumbnailPath);
});

// Delete photo
app.delete('/api/photos/:filename', authenticate, async (req, res) => {
    try {
        const filename = req.params.filename;
        
        // Security check: prevent directory traversal
        if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
            return res.status(400).json({ error: 'Invalid filename' });
        }

        const filePath = path.join(STORAGE_PATH, filename);
        
        // For video files, thumbnail has .jpg extension; for images, use same filename
        const ext = path.extname(filename).toLowerCase();
        const isVideo = ['.mp4', '.mov', '.avi'].includes(ext);
        const thumbnailFilename = isVideo ? filename.replace(ext, '.jpg') : filename;
        const thumbnailPath = path.join(THUMBNAILS_PATH, thumbnailFilename);

        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ error: 'File not found' });
        }

        // Delete main file
        await fs.remove(filePath);

        // Delete thumbnail if exists
        if (fs.existsSync(thumbnailPath)) {
            await fs.remove(thumbnailPath);
        }
        
        // Remove metadata for this photo
        await removePhotoMetadata(filename);

        res.json({ message: 'File deleted successfully' });
        
        // Refresh ZIP cache in background after successful deletion
        setImmediate(() => {
            refreshZipCache().catch(err => {
                console.error('Error refreshing ZIP cache after deletion:', err);
            });
        });
        
    } catch (error) {
        console.error('Delete error:', error);
        res.status(500).json({ error: 'Failed to delete file' });
    }
});

// Download all photos as ZIP (cached version)
app.get('/api/download-all', authenticate, async (req, res) => {
    try {
        const userAgent = req.get('User-Agent') || 'unknown';
        const clientIP = req.ip || req.connection.remoteAddress || 'unknown';
        console.log(`ZIP download request received from ${clientIP}, User-Agent: ${userAgent.substring(0, 100)}`);
        
        // Check if cache is valid
        console.log('Checking ZIP cache validity...');
        const cacheValid = await isZipCacheValid();
        
        if (!cacheValid) {
            console.log('ZIP cache is invalid, generating fresh cache...');
            const cacheGenerated = await generateZipCache();
            
            if (!cacheGenerated) {
                console.log('Failed to generate ZIP cache - no photos found');
                return res.status(404).json({ error: 'No photos available for download' });
            }
            console.log('Fresh ZIP cache generated successfully');
        } else {
            console.log('Using existing valid ZIP cache');
        }
        
        // Check if cache file exists
        if (!await fs.pathExists(ZIP_CACHE_FILE)) {
            console.error('ZIP cache file does not exist after validation/generation');
            return res.status(500).json({ error: 'Failed to prepare download file' });
        }
        
        // Get cache file stats for content-length and last-modified headers
        const cacheStats = await fs.stat(ZIP_CACHE_FILE);
        console.log(`ZIP cache file size: ${(cacheStats.size / 1024 / 1024).toFixed(2)} MB`);
        
        // Verify file is not empty
        if (cacheStats.size === 0) {
            console.error('ZIP cache file is empty');
            return res.status(500).json({ error: 'Download file is empty' });
        }
        
        // Set response headers for ZIP download
        const eventName = process.env.EVENT_NAME || 'Event';
        const cleanEventName = eventName.replace(/[^a-zA-Z0-9-]/g, '_');
        const zipFilename = `Photos_${cleanEventName}_${new Date().toISOString().split('T')[0]}.zip`;
        
        // Set headers for proper download handling
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);
        res.setHeader('Content-Length', cacheStats.size);
        res.setHeader('Last-Modified', cacheStats.mtime.toUTCString());
        res.setHeader('Cache-Control', 'no-cache'); // Prevent browser caching issues
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition'); // Allow frontend to read filename
        
        console.log(`Serving cached ZIP file: ${zipFilename} (${(cacheStats.size / 1024 / 1024).toFixed(2)} MB)`);
        
        // Handle client disconnect
        req.on('close', () => {
            console.log('Client disconnected during ZIP download');
        });
        
        // Stream the cached file to response
        const readStream = fs.createReadStream(ZIP_CACHE_FILE);
        let bytesTransferred = 0;
        
        readStream.on('data', (chunk) => {
            bytesTransferred += chunk.length;
        });
        
        readStream.on('error', (err) => {
            console.error('Error reading cached ZIP file:', err);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Failed to serve ZIP file' });
            } else {
                res.end();
            }
        });
        
        readStream.on('end', () => {
            console.log(`ZIP download completed successfully: ${(bytesTransferred / 1024 / 1024).toFixed(2)} MB transferred`);
        });
        
        // Pipe the cached file to response
        readStream.pipe(res);
        
    } catch (error) {
        console.error('ZIP download error:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to create ZIP download' });
        }
    }
});

// Authentication endpoint
app.post('/api/authenticate', 
    authLimiter,
    [
        body('password').notEmpty().withMessage('Password is required'),
        body('name').isLength({ min: 1, max: 50 }).trim().escape().withMessage('Name must be 1-50 characters')
    ],
    async (req, res) => {
        try {
            // Validate request
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({ error: 'Validation failed', details: errors.array() });
            }

            const { password, name } = req.body;

            // Verify password
            if (!verifyPassword(password)) {
                console.log(`Failed authentication attempt for user: ${name} from IP: ${req.ip}`);
                return res.status(401).json({ error: 'Invalid password' });
            }

            // Create session - configurable duration via env
            const sessionToken = generateSessionToken();
            const sessionDurationMs = (parseInt(process.env.SESSION_DURATION_HOURS) || 24) * 60 * 60 * 1000;
            const session = {
                token: sessionToken,
                userName: name,
                createdAt: Date.now(),
                expiresAt: Date.now() + sessionDurationMs,
                lastActivity: Date.now(),
                ip: req.ip,
                userAgent: req.get('User-Agent') || ''
            };

            sessions.set(sessionToken, session);
            await saveSessions();

            console.log(`Successful authentication for user: ${name} from IP: ${req.ip}`);

            res.json({
                success: true,
                sessionToken,
                userName: name,
                expiresAt: session.expiresAt
            });

        } catch (error) {
            console.error('Authentication error:', error);
            res.status(500).json({ error: 'Authentication failed' });
        }
    }
);

// Session validation endpoint
app.get('/api/validate-session', authenticateSession, (req, res) => {
    res.json({
        valid: true,
        userName: req.session.userName,
        expiresAt: req.session.expiresAt
    });
});

// Logout endpoint
app.post('/api/logout', (req, res) => {
    const sessionToken = req.headers['x-session-token'] || req.cookies?.sessionToken;
    
    if (sessionToken && sessions.has(sessionToken)) {
        sessions.delete(sessionToken);
        saveSessions();
        console.log(`User logged out, session token: ${sessionToken.substring(0, 8)}...`);
    }
    
    res.json({ success: true });
});

// Serve static files (frontend)
app.use(express.static(path.join(__dirname, '..'), {
    index: 'index.html',
    setHeaders: (res, path) => {
        if (path.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

// Error handling middleware
app.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ error: 'File too large' });
        }
        if (error.code === 'LIMIT_FILE_COUNT') {
            return res.status(400).json({ error: 'Too many files' });
        }
    }
    
    console.error('Server error:', error);
    res.status(500).json({ error: 'Internal server error' });
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
});

// Start server
app.listen(PORT, async () => {
    console.log(`🚀 Photo Share Server running on port ${PORT}`);
    console.log(`📁 Storage path: ${STORAGE_PATH}`);
    console.log(`🔒 Security: Session-based authentication enabled`);
    console.log(`🌐 Environment: ${process.env.NODE_ENV || 'development'}`);
    
    // Check storage accessibility
    if (!fs.existsSync(STORAGE_PATH)) {
        console.warn('⚠️  Warning: Storage path does not exist. Please check your STORAGE_PATH configuration.');
    }
    
    // Initialize sessions
    console.log('🔐 Loading sessions...');
    await loadSessions();
    
    // Initialize ZIP cache on startup
    console.log('🗜️  Initializing ZIP cache...');
    generateZipCache().then((success) => {
        if (success) {
            console.log('✅ ZIP cache initialized successfully');
        } else {
            console.log('ℹ️  No photos found - ZIP cache will be created when photos are uploaded');
        }
    }).catch((err) => {
        console.error('❌ Error initializing ZIP cache:', err);
    });
    
    // Generate missing video thumbnails on startup
    console.log('🎬 Checking for missing video thumbnails...');
    regenerateMissingThumbnails().then((count) => {
        if (count > 0) {
            console.log(`✅ Generated ${count} missing video thumbnails`);
        } else {
            console.log('ℹ️  All video thumbnails are up to date');
        }
    }).catch((err) => {
        console.error('❌ Error checking video thumbnails:', err);
    });
});

module.exports = app;
