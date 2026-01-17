# ==============================================================================
# Multi-stage Dockerfile for Photo Share Application
# ==============================================================================
# This Dockerfile creates an optimized production image with media processing tools
# ==============================================================================

# Stage 1: Base image with system dependencies
FROM node:20-alpine AS base

# Install system dependencies for media processing
# - ffmpeg: Video processing and thumbnail generation
# - imagemagick: Image manipulation
# - libheif-tools: HEIC/HEIF image format support
# - exiftool (perl-image-exiftool): EXIF metadata extraction
RUN apk add --no-cache \
    ffmpeg \
    imagemagick \
    libheif-tools \
    perl-image-exiftool \
    && rm -rf /var/cache/apk/*

# Stage 2: Dependencies installation
FROM base AS dependencies

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install production dependencies only
RUN npm ci --only=production && \
    npm cache clean --force

# Stage 3: Production image
FROM base AS production

# Create non-root user for security
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001

WORKDIR /app

# Copy installed dependencies from dependencies stage
COPY --from=dependencies /app/node_modules ./node_modules

# Copy application code
COPY --chown=nodejs:nodejs . .

# Create required directories with correct permissions
RUN mkdir -p /app/uploads /app/uploads/thumbnails /app/server/cache && \
    chown -R nodejs:nodejs /app/uploads /app/server

# Switch to non-root user
USER nodejs

# Expose application port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD node -e "require('http').get('http://localhost:3000/api/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})"

# Set environment variables
ENV NODE_ENV=production \
    PORT=3000

# Start the application
CMD ["node", "server/server.js"]
