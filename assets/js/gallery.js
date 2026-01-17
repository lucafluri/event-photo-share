// Backend API Configuration - use current origin
const API_BASE_URL = window.location.origin;

// App Configuration (loaded from server)
let appConfig = null;

// Authentication and User Management
let isAuthenticated = false;
let currentUser = null;
let sessionToken = null;

let photos = [];
let loadedPhotos = new Set();

// Load and apply app configuration
async function loadAppConfig() {
    try {
        const response = await fetch(`${API_BASE_URL}/api/config`);
        if (response.ok) {
            appConfig = await response.json();
            applyAppConfig(appConfig);
        }
    } catch (error) {
        console.log('Could not load app config, using defaults:', error.message);
    }
}

// Apply configuration to the page
function applyAppConfig(config) {
    // Apply branding text only - all styling is in CSS
    const appTitle = document.getElementById('appTitle');
    const appSubtitle = document.getElementById('appSubtitle');
    const authTitle = document.getElementById('authTitle');
    const authSubtitleText = document.getElementById('authSubtitleText');

    if (appTitle && config.appTitle) {
        appTitle.textContent = config.appTitle;
        document.title = config.appTitle;
    }
    if (appSubtitle && config.appSubtitle) {
        appSubtitle.textContent = config.appSubtitle;
    }
    if (authTitle && config.authTitle) {
        authTitle.textContent = config.authTitle;
    }
    if (authSubtitleText && config.authSubtitle) {
        authSubtitleText.textContent = config.authSubtitle;
    }
}

// Sorting state
let currentSortOption = 'captureTime-desc'; // Combined sort by and order

// Authentication Functions
async function checkAuthentication() {
    const storedToken = localStorage.getItem('sessionToken');
    const storedUser = localStorage.getItem('galleryUser');
    
    if (storedToken && storedUser) {
        try {
            // Validate session with server
            const response = await fetch(`${API_BASE_URL}/api/validate-session`, {
                method: 'GET',
                headers: {
                    'X-Session-Token': storedToken
                }
            });
            
            if (response.ok) {
                const sessionData = await response.json();
                isAuthenticated = true;
                currentUser = JSON.parse(storedUser);
                sessionToken = storedToken;
                document.body.className = 'authenticated';
                return true;
            } else {
                // Session invalid, clear storage
                localStorage.removeItem('sessionToken');
                localStorage.removeItem('galleryUser');
            }
        } catch (error) {
            console.error('Error validating session:', error);
        }
    }
    
    // Not authenticated or expired
    isAuthenticated = false;
    currentUser = null;
    sessionToken = null;
    document.body.className = 'not-authenticated';
    return false;
}

async function authenticateUser(password, name) {
    try {
        const response = await fetch(`${API_BASE_URL}/api/authenticate`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                password: password,
                name: name.trim()
            })
        });
        
        const data = await response.json();
        
        if (response.ok && data.success) {
            isAuthenticated = true;
            currentUser = {
                name: data.userName,
                loginTime: new Date().toISOString()
            };
            sessionToken = data.sessionToken;
            
            // Store session token and user info
            localStorage.setItem('sessionToken', sessionToken);
            localStorage.setItem('galleryUser', JSON.stringify(currentUser));
            
            document.body.className = 'authenticated';
            console.log(`User authenticated: ${currentUser.name}`);
            
            // Load photos after authentication
            loadPhotos();
            
            return true;
        } else {
            console.error('Authentication failed:', data.error);
            return false;
        }
    } catch (error) {
        console.error('Authentication error:', error);
        return false;
    }
}

function showAuthError(message) {
    const errorEl = document.getElementById('authError');
    errorEl.textContent = message;
    errorEl.style.display = 'block';
    
    // Hide error after 5 seconds
    setTimeout(() => {
        errorEl.style.display = 'none';
    }, 5000);
}

async function handleAuthSubmit(event) {
    event.preventDefault();
    
    const password = document.getElementById('authPassword').value;
    const name = document.getElementById('authName').value;
    
    if (!password) {
        showAuthError('Please enter the password');
        return;
    }
    
    if (!name.trim()) {
        showAuthError('Please enter your name');
        return;
    }
    
    // Disable form during authentication
    const submitButton = document.querySelector('.auth-submit');
    const originalText = submitButton.textContent;
    submitButton.disabled = true;
    submitButton.textContent = 'Authenticating...';
    
    try {
        const success = await authenticateUser(password, name);
        
        if (success) {
            // Successfully authenticated - modal will be hidden by CSS class change
            console.log('Authentication successful');
        } else {
            showAuthError('Invalid password. Please try again.');
            // Clear password field but keep name
            document.getElementById('authPassword').value = '';
        }
    } catch (error) {
        showAuthError('Authentication failed. Please try again.');
        console.error('Auth submit error:', error);
    } finally {
        // Re-enable form
        submitButton.disabled = false;
        submitButton.textContent = originalText;
    }
}

// Password visibility toggle function
function togglePasswordVisibility() {
    const passwordInput = document.getElementById('authPassword');
    const toggleIcon = document.getElementById('passwordToggleIcon');
    
    if (passwordInput.type === 'password') {
        passwordInput.type = 'text';
        toggleIcon.textContent = '🙈';
    } else {
        passwordInput.type = 'password';
        toggleIcon.textContent = '👁️';
    }
}

// File upload handling
const fileInput = document.getElementById('fileInput');
const uploadArea = document.querySelector('.upload-area');
const progressContainer = document.querySelector('.progress-container');
const progressFill = document.querySelector('.progress-fill');
const uploadStatus = document.querySelector('.upload-status');
const galleryGrid = document.getElementById('galleryGrid');

// IntersectionObserver for lazy loading
let photoObserver = null;

// Cached ZIP size subtitle
let cachedZipSizeText = null;

// Human readable bytes
function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return null;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    const val = bytes / Math.pow(1024, i);
    return `${val.toFixed(val >= 100 || i === 0 ? 0 : val >= 10 ? 1 : 2)} ${units[i]}`;
}

// Update the download button label to include ZIP size as subtitle
async function updateDownloadButtonSize() {
    const btn = document.getElementById('downloadAllBtn');
    if (!btn) return;
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);
        const response = await fetch(`${API_BASE_URL}/api/download-all`, {
            method: 'HEAD',
            headers: {
                'X-Session-Token': sessionToken || ''
            },
            signal: controller.signal,
            cache: 'no-cache'
        });
        clearTimeout(timeoutId);
        if (!response.ok) return;
        const sizeHeader = response.headers.get('Content-Length') || response.headers.get('content-length');
        const sizeText = sizeHeader ? formatBytes(parseInt(sizeHeader, 10)) : null;
        if (sizeText) {
            cachedZipSizeText = `Size: ${sizeText}`;
            const existingSvg = btn.querySelector('svg');
            const svgHtml = existingSvg ? existingSvg.outerHTML : '';
            btn.innerHTML = `${svgHtml}<span class="btn-text"><span class="btn-label">Download All Photos</span><span class="btn-subtitle">${cachedZipSizeText}</span></span>`;
        }
    } catch (_) {
        // Ignore size update failures
    }
}

// API Helper function
const apiRequest = async (endpoint, options = {}) => {
    const url = `${API_BASE_URL}/api${endpoint}`;
    const defaultOptions = {
        headers: {
            'X-Session-Token': sessionToken || '',
            ...options.headers
        }
    };
    
    const response = await fetch(url, { ...defaultOptions, ...options });
    
    if (!response.ok) {
        // If unauthorized, clear authentication and redirect to login
        if (response.status === 401) {
            localStorage.removeItem('sessionToken');
            localStorage.removeItem('galleryUser');
            isAuthenticated = false;
            currentUser = null;
            sessionToken = null;
            document.body.className = 'not-authenticated';
        }
        
        const error = await response.json().catch(() => ({ error: 'Network error' }));
        throw new Error(error.error || `HTTP ${response.status}`);
    }
    
    return response.json();
};

// Drag and drop
uploadArea.addEventListener('dragover', (e) => {
    e.preventDefault();
    uploadArea.classList.add('dragover');
});

uploadArea.addEventListener('dragleave', () => {
    uploadArea.classList.remove('dragover');
});

uploadArea.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadArea.classList.remove('dragover');
    handleFiles(e.dataTransfer.files);
});

fileInput.addEventListener('change', (e) => {
    handleFiles(e.target.files);
});

async function handleFiles(files) {
    if (files.length === 0) return;
    
    // Check authentication before upload
    if (!isAuthenticated || !currentUser) {
        showUploadStatus('error', 'Please authenticate first');
        return;
    }

    progressContainer.style.display = 'block';
    uploadStatus.style.display = 'none';
    progressFill.style.width = '0%';

    try {
        // Create FormData for file upload
        const formData = new FormData();
        Array.from(files).forEach(file => {
            formData.append('photos', file);
        });
        
        // Add user name to upload if no session token (shouldn't happen with session auth)
        if (currentUser?.name && !sessionToken) {
            formData.append('uploaderName', currentUser.name);
        }

        // Upload files with progress tracking
        const xhr = new XMLHttpRequest();
        
        xhr.upload.addEventListener('progress', (e) => {
            if (e.lengthComputable) {
                const percentComplete = (e.loaded / e.total) * 100;
                progressFill.style.width = percentComplete + '%';
            }
        });

        xhr.addEventListener('load', async () => {
            progressContainer.style.display = 'none';
            
            if (xhr.status === 200) {
                const response = JSON.parse(xhr.responseText);
                // Clear loaded photos cache to force reload of all images
                loadedPhotos.clear();
                await loadPhotos(); // Refresh gallery (includes sorting)
                // Force immediate loading of new photos
                setTimeout(() => {
                    loadAllPhotos();
                }, 100);
                showUploadStatus('success', response.message);
            } else {
                const error = JSON.parse(xhr.responseText);
                showUploadStatus('error', error.error || 'Upload failed');
            }
            
            fileInput.value = '';
        });

        xhr.addEventListener('error', () => {
            progressContainer.style.display = 'none';
            showUploadStatus('error', 'Upload failed - network error');
            fileInput.value = '';
        });

        xhr.open('POST', `${API_BASE_URL}/api/upload`);
        
        // Set authentication headers
        if (sessionToken) {
            xhr.setRequestHeader('X-Session-Token', sessionToken);
        }
        
        xhr.send(formData);

    } catch (error) {
        progressContainer.style.display = 'none';
        showUploadStatus('error', error.message || 'Upload failed');
        fileInput.value = '';
    }
}

function showUploadStatus(type, message) {
    uploadStatus.className = `upload-status ${type}`;
    uploadStatus.textContent = message;
    uploadStatus.style.display = 'block';
    
    setTimeout(() => {
        uploadStatus.style.display = 'none';
    }, 5000);
}

// Load photos from backend
async function loadPhotos() {
    try {
        const response = await apiRequest('/photos');
        photos = response.photos || [];
        applySorting();
        updateGallery();
        updateMediaStats();
        
    } catch (error) {
        console.error('Error loading photos:', error);
        showUploadStatus('error', 'Failed to load photos: ' + error.message);
    }
}

// Sorting functions
function sortPhotos(photos, sortOption) {
    const [sortBy, sortOrder] = sortOption.split('-');
    
    return [...photos].sort((a, b) => {
        let aValue, bValue;
        
        // Get the values to compare
        if (sortBy === 'captureTime') {
            aValue = a.captureTime ? new Date(a.captureTime).getTime() : 0;
            bValue = b.captureTime ? new Date(b.captureTime).getTime() : 0;
        } else { // uploadTime
            aValue = new Date(a.uploadTime).getTime();
            bValue = new Date(b.uploadTime).getTime();
        }
        
        // Handle missing values (put them at the end)
        if (aValue === 0 && bValue === 0) return 0;
        if (aValue === 0) return 1;
        if (bValue === 0) return -1;
        
        // Sort based on order
        if (sortOrder === 'desc') {
            return bValue - aValue; // newest first
        } else {
            return aValue - bValue; // oldest first
        }
    });
}

function applySorting() {
    if (photos.length === 0) return;
    
    photos = sortPhotos(photos, currentSortOption);
    
    // Clear loaded photos cache since indices will change
    loadedPhotos.clear();
}

// Called when sort dropdown changes
function applyCombinedSorting() {
    const sortSelect = document.getElementById('sortBy');
    currentSortOption = sortSelect.value;
    
    // Apply sorting and update gallery
    applySorting();
    updateGallery();
}

function updateGallery() {
    const sortControls = document.getElementById('sortControls');
    
    if (photos.length === 0) {
        // galleryGrid.innerHTML = '<div class="no-photos">No photos uploaded yet. Be the first to share a memory.</div>';
        // Hide sort controls when no photos
        if (sortControls) sortControls.style.display = 'none';
        // Ensure stats show zeros when no media
        updateMediaStats();
        return;
    }

    // Show sort controls when photos are available
    if (sortControls) sortControls.style.display = 'flex';

    // Create grid with proper sizing immediately - no waiting for images
    galleryGrid.innerHTML = photos.map((photo, index) => {
        return `
            <div class="photo-item loading" data-index="${index}" onclick="openLightbox(${index})">
                <img alt="Photo" width="800" height="800" decoding="async" loading="lazy" />
                <div class="loading-spinner"></div>
            </div>
        `;
    }).join('');
    
    // Start loading images asynchronously
    loadAllPhotos();
}

// Media statistics (images/videos) at the top
function updateMediaStats() {
    const statsEl = document.getElementById('mediaStats');
    if (!statsEl) return;

    const imageCount = photos.filter(p => p.type === 'image').length;
    const videoCount = photos.filter(p => p.type !== 'image').length; // treat others as videos

    const imgLabel = imageCount === 1 ? 'image' : 'images';
    const vidLabel = videoCount === 1 ? 'video' : 'videos';

    statsEl.textContent = `${imageCount} ${imgLabel} · ${videoCount} ${vidLabel}`;
}

let currentLightboxIndex = 0;

function openLightbox(index) {
    if (photos.length === 0) return;
    
    currentLightboxIndex = index;
    const lightbox = document.getElementById('lightbox');
    
    // Preload images around current index
    preloadAroundIndex(index);
    
    updateLightboxContent();
    lightbox.style.display = 'block';
    document.body.style.overflow = 'hidden';
}

async function updateLightboxContent() {
    if (photos.length === 0) return;
    
    // Always stop and hide any playing video before switching content
    stopAndHideVideo();

    // Reset zoom when switching photos
    scale = 1;
    translateX = 0;
    translateY = 0;
    
    const photo = photos[currentLightboxIndex];
    const lightboxImage = document.getElementById('lightboxImage');
    const lightboxVideo = document.getElementById('lightboxVideo');
    const lightboxCounter = document.getElementById('lightboxCounter');
    const lightboxDate = document.getElementById('lightboxDate');
    const lightboxInfo = document.getElementById('lightboxInfo');
    const lightboxContent = document.querySelector('.lightbox-content');
    
    // Immediately hide both image and video elements to prevent showing old content
    lightboxImage.style.display = 'none';
    lightboxVideo.style.display = 'none';
    
    // Clear previous content to prevent flash of old image
    lightboxImage.src = '';
    lightboxVideo.src = '';
    
    // Show loading indicator
    lightboxContent.classList.add('loading');
    
    const fullImageUrl = `${API_BASE_URL}/api/photos/${photo.filename}`;

    try {
        // Load media with authentication
        // console.log(`Fetching lightbox media: ${fullImageUrl}`);
        
        // Add timeout for large video files (60 seconds)
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 60000);
        
        const response = await fetch(fullImageUrl, {
            headers: {
                'X-Session-Token': sessionToken || ''
            },
            signal: controller.signal
        });
        
        clearTimeout(timeoutId);
        
        // console.log(`Lightbox fetch response: ${response.status} ${response.statusText}`);
        
        if (response.ok) {
            const blob = await response.blob();
            // console.log(`Blob created, size: ${blob.size} bytes, type: ${blob.type}`);
            const blobUrl = URL.createObjectURL(blob);
            // console.log(`Blob URL created: ${blobUrl}`);
            
            if (photo.type === 'image') {
                lightboxImage.src = blobUrl;
                lightboxImage.style.display = 'block';
                lightboxVideo.style.display = 'none';
                // Remove loading indicator
                lightboxContent.classList.remove('loading');
            } else {
                // Handle video loading with proper error handling
                // console.log(`Loading video in lightbox: ${photo.filename}`);
                
                // Clear any previous video source
                lightboxVideo.src = '';
                lightboxVideo.load();
                
                // Set up event listeners before setting src
                const onVideoCanPlay = () => {
                    // console.log(`Video can play: ${photo.filename}`);
                    lightboxVideo.style.display = 'block';
                    lightboxImage.style.display = 'none';
                    // Remove loading indicator
                    lightboxContent.classList.remove('loading');
                    // Remove event listeners
                    lightboxVideo.removeEventListener('canplay', onVideoCanPlay);
                    lightboxVideo.removeEventListener('error', onVideoError);
                };
                
                const onVideoError = (e) => {
                    console.error(`Video loading error for ${photo.filename}:`, e);
                    console.error('Video error details:', {
                        error: lightboxVideo.error,
                        networkState: lightboxVideo.networkState,
                        readyState: lightboxVideo.readyState
                    });
                    // Remove loading indicator on error
                    lightboxContent.classList.remove('loading');
                    // Remove event listeners
                    lightboxVideo.removeEventListener('canplay', onVideoCanPlay);
                    lightboxVideo.removeEventListener('error', onVideoError);
                };
                
                lightboxVideo.addEventListener('canplay', onVideoCanPlay);
                lightboxVideo.addEventListener('error', onVideoError);
                
                // Set the video source
                lightboxVideo.src = blobUrl;
                lightboxVideo.load();
            }
        } else {
            console.error('Failed to load lightbox media:', response.status, response.statusText);
            // Remove loading indicator on error
            lightboxContent.classList.remove('loading');
        }
    } catch (error) {
        if (error.name === 'AbortError') {
            console.error('Lightbox media loading timed out:', photo.filename);
        } else {
            console.error('Error loading lightbox media:', error);
        }
        // Remove loading indicator on error
        lightboxContent.classList.remove('loading');
    }

    // Update info display
    lightboxCounter.textContent = `${currentLightboxIndex + 1} / ${photos.length}`;
    
    // Format and display capture time or upload time
    let dateText = '';
    if (photo.captureTime) {
        const captureDate = new Date(photo.captureTime);
        dateText = captureDate.toLocaleDateString('en-US', { 
            month: 'short', 
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    } else if (photo.uploadTime) {
        const uploadDate = new Date(photo.uploadTime);
        dateText = uploadDate.toLocaleDateString('en-US', { 
            month: 'short', 
            day: 'numeric'
        });
    }
    
    if (lightboxDate) {
        lightboxDate.textContent = dateText;
    }
    
    // Show uploader information
    const lightboxUploader = document.getElementById('lightboxUploader');
    if (lightboxUploader && photo.uploadedBy) {
        lightboxUploader.textContent = `From ${photo.uploadedBy}`;
        lightboxUploader.style.display = 'block';
    } else if (lightboxUploader) {
        lightboxUploader.style.display = 'none';
    }
    
    // Show info initially, then auto-hide after 3 seconds
    if (lightboxInfo) {
        lightboxInfo.classList.remove('fade-out');
        clearTimeout(lightboxInfo.fadeTimeout);
        lightboxInfo.fadeTimeout = setTimeout(() => {
            lightboxInfo.classList.add('fade-out');
        }, 3000);
    }
    
    // Update navigation button visibility
    const prevBtn = document.querySelector('.lightbox-prev');
    const nextBtn = document.querySelector('.lightbox-next');
    
    prevBtn.style.display = photos.length > 1 ? 'block' : 'none';
    nextBtn.style.display = photos.length > 1 ? 'block' : 'none';
    
    // Apply initial transform
    updateLightboxTransform();
}

function nextPhoto() {
    if (photos.length <= 1) return;
    // Extra safety: stop any playing video before changing index
    stopAndHideVideo();
    currentLightboxIndex = (currentLightboxIndex + 1) % photos.length;
    preloadAroundIndex(currentLightboxIndex);
    updateLightboxContent();
    showLightboxInfo(); // Show info when navigating
}

function previousPhoto() {
    if (photos.length <= 1) return;
    // Extra safety: stop any playing video before changing index
    stopAndHideVideo();
    currentLightboxIndex = (currentLightboxIndex - 1 + photos.length) % photos.length;
    preloadAroundIndex(currentLightboxIndex);
    updateLightboxContent();
    showLightboxInfo(); // Show info when navigating
}

// Helper to ensure any playing video stops, releases resources, and is hidden
function stopAndHideVideo() {
    const lightboxVideo = document.getElementById('lightboxVideo');
    if (lightboxVideo) {
        try {
            lightboxVideo.pause();
            lightboxVideo.currentTime = 0;
        } catch {}
        // Attempt to exit Picture-in-Picture if active
        try {
            if (document.pictureInPictureElement) {
                document.exitPictureInPicture().catch(() => {});
            }
        } catch {}
        // Attempt to exit fullscreen if active
        try {
            if (document.fullscreenElement) {
                document.exitFullscreen().catch(() => {});
            }
        } catch {}
        // Clear any MediaStream source
        try { lightboxVideo.srcObject = null; } catch {}
        // Clear source to stop streaming/buffering
        lightboxVideo.removeAttribute('src');
        // Reload to apply cleared source across browsers
        try { lightboxVideo.load(); } catch {}
        // Hide the video to avoid flash when reopening on images
        lightboxVideo.style.display = 'none';
    }
}

// Harden the video element to reduce persistent system players
document.addEventListener('DOMContentLoaded', () => {
    const lightboxVideo = document.getElementById('lightboxVideo');
    if (lightboxVideo) {
        // Inline playback on iOS Safari
        lightboxVideo.setAttribute('playsinline', '');
        lightboxVideo.setAttribute('webkit-playsinline', '');
        // Reduce PiP availability
        try { lightboxVideo.disablePictureInPicture = true; } catch {}
        // Limit some controls that can invoke external players
        const existing = lightboxVideo.getAttribute('controlsList') || '';
        const controlsList = (existing + ' nodownload noplaybackrate').trim();
        lightboxVideo.setAttribute('controlsList', controlsList);
    }
});

function closeLightbox() {
    const lightbox = document.getElementById('lightbox');
    const lightboxInfo = document.getElementById('lightboxInfo');
    
    lightbox.style.display = 'none';
    document.body.style.overflow = 'auto';
    
    // Clear any auto-hide timers
    if (lightboxInfo && lightboxInfo.fadeTimeout) {
        clearTimeout(lightboxInfo.fadeTimeout);
    }
    
    // Reset any zoom/pan transforms
    const content = lightbox.querySelector('.lightbox-content');
    if (content) {
        content.style.transform = 'translate(-50%, -50%) scale(1)';
    }
    // Ensure any playing video stops and releases resources
    stopAndHideVideo();
}

// Show lightbox info temporarily when user interacts
function showLightboxInfo() {
    const lightboxInfo = document.getElementById('lightboxInfo');
    if (lightboxInfo) {
        lightboxInfo.classList.remove('fade-out');
        clearTimeout(lightboxInfo.fadeTimeout);
        lightboxInfo.fadeTimeout = setTimeout(() => {
            lightboxInfo.classList.add('fade-out');
        }, 2000); // Shorter timeout for re-shows
    }
}

// Keyboard navigation
document.addEventListener('keydown', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        // Show info on any keyboard interaction
        showLightboxInfo();
        
        switch(e.key) {
            case 'Escape':
                closeLightbox();
                break;
            case 'ArrowLeft':
            case 'a':
            case 'A':
                e.preventDefault();
                previousPhoto();
                break;
            case 'ArrowRight':
            case 'd':
            case 'D':
                e.preventDefault();
                nextPhoto();
                break;
            case ' ': // Spacebar
                e.preventDefault();
                nextPhoto();
                break;
        }
    }
});

// Click outside to close (only left-click)
document.getElementById('lightbox').addEventListener('click', function(e) {
    if (e.target === this) {
        closeLightbox();
    } else {
        // Show info on any click in lightbox
        showLightboxInfo();
    }
});

// Show info on mouse movement in lightbox
let mouseMoveTimer;
document.getElementById('lightbox').addEventListener('mousemove', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        clearTimeout(mouseMoveTimer);
        showLightboxInfo();
    }
});

// Hide cursor after inactivity (for clean viewing experience)
document.getElementById('lightbox').addEventListener('mousemove', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        lightbox.style.cursor = 'default';
        clearTimeout(lightbox.cursorTimer);
        lightbox.cursorTimer = setTimeout(() => {
            if (scale <= 1) { // Only hide cursor when not zoomed
                lightbox.style.cursor = 'none';
            }
        }, 3000);
    }
});

// Pinch/zoom and pan functionality for lightbox
let scale = 1;
let translateX = 0;
let translateY = 0;
let lastPinchDistance = 0;
let isPinching = false;
let isPanning = false;
let initialDistance = 0;
let lastTouchX = 0;
let lastTouchY = 0;
let panStartX = 0;
let panStartY = 0;

function getDistance(touches) {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.sqrt(dx * dx + dy * dy);
}

function getCenter(touches) {
    return {
        x: (touches[0].clientX + touches[1].clientX) / 2,
        y: (touches[0].clientY + touches[1].clientY) / 2
    };
}

document.getElementById('lightbox').addEventListener('touchstart', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        // Don't interfere with button clicks
        if (e.target.closest('.lightbox-close, .lightbox-nav, .lightbox-prev, .lightbox-next')) {
            return;
        }
        
        if (e.touches.length === 2) {
            e.preventDefault();
            isPinching = true;
            isPanning = false;
            initialDistance = getDistance(e.touches);
            lastPinchDistance = initialDistance;
        } else if (e.touches.length === 1 && scale > 1) {
            // Single touch for panning when zoomed
            e.preventDefault();
            isPanning = true;
            isPinching = false;
            panStartX = e.touches[0].clientX;
            panStartY = e.touches[0].clientY;
            lastTouchX = panStartX;
            lastTouchY = panStartY;
        }
    }
}, { passive: false });

document.getElementById('lightbox').addEventListener('touchmove', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        // Don't interfere with button clicks
        if (e.target.closest('.lightbox-close, .lightbox-nav, .lightbox-prev, .lightbox-next')) {
            return;
        }
        
        if (isPinching && e.touches.length === 2) {
            e.preventDefault();
            
            const currentDistance = getDistance(e.touches);
            const scaleChange = currentDistance / lastPinchDistance;
            
            const newScale = Math.min(Math.max(scale * scaleChange, 0.5), 3);
            
            if (newScale !== scale) {
                scale = newScale;
                updateLightboxTransform();
            }
            
            lastPinchDistance = currentDistance;
        } else if (isPanning && e.touches.length === 1) {
            e.preventDefault();
            
            const currentX = e.touches[0].clientX;
            const currentY = e.touches[0].clientY;
            
            const deltaX = currentX - lastTouchX;
            const deltaY = currentY - lastTouchY;
            
            translateX += deltaX / scale;
            translateY += deltaY / scale;
            
            // Constrain panning to image bounds
            const maxTranslateX = (window.innerWidth * (scale - 1)) / (2 * scale);
            const maxTranslateY = (window.innerHeight * (scale - 1)) / (2 * scale);
            
            translateX = Math.max(-maxTranslateX, Math.min(maxTranslateX, translateX));
            translateY = Math.max(-maxTranslateY, Math.min(maxTranslateY, translateY));
            
            updateLightboxTransform();
            
            lastTouchX = currentX;
            lastTouchY = currentY;
        }
    }
}, { passive: false });

document.getElementById('lightbox').addEventListener('touchend', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        if (e.touches.length < 2) {
            isPinching = false;
        }
        
        if (e.touches.length === 0) {
            isPanning = false;
            
            // Reset zoom if scale is close to 1
            if (scale < 1.1 && scale > 0.9) {
                scale = 1;
                translateX = 0;
                translateY = 0;
                updateLightboxTransform();
            }
        }
    }
}, { passive: true });

// Mouse wheel zoom support for desktop
document.getElementById('lightbox').addEventListener('wheel', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        // Don't interfere with button clicks
        if (e.target.closest('.lightbox-close, .lightbox-nav, .lightbox-prev, .lightbox-next')) {
            return;
        }
        
        e.preventDefault();
        
        const scaleChange = e.deltaY > 0 ? 0.9 : 1.1;
        const newScale = Math.min(Math.max(scale * scaleChange, 0.5), 3);
        
        if (newScale !== scale) {
            scale = newScale;
            
            // Reset translation when zooming out to 1x
            if (scale === 1) {
                translateX = 0;
                translateY = 0;
            }
            
            updateLightboxTransform();
        }
    }
}, { passive: false });

// Mouse drag support for desktop panning
let isMouseDragging = false;
let mouseStartX = 0;
let mouseStartY = 0;

document.getElementById('lightbox').addEventListener('mousedown', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block' && scale > 1 && e.button === 0) {
        // Don't interfere with button clicks or right-clicks
        if (e.target.closest('.lightbox-close, .lightbox-nav, .lightbox-prev, .lightbox-next')) {
            return;
        }
        
        e.preventDefault();
        isMouseDragging = true;
        mouseStartX = e.clientX;
        mouseStartY = e.clientY;
        lightbox.style.cursor = 'grabbing';
    }
    // Allow right-clicks (button === 2) to pass through for context menu
}, { passive: false });

document.getElementById('lightbox').addEventListener('mousemove', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block' && isMouseDragging) {
        // Don't interfere with button clicks
        if (e.target.closest('.lightbox-close, .lightbox-nav, .lightbox-prev, .lightbox-next')) {
            return;
        }
        
        e.preventDefault();
        
        const deltaX = e.clientX - mouseStartX;
        const deltaY = e.clientY - mouseStartY;
        
        translateX += deltaX / scale;
        translateY += deltaY / scale;
        
        // Constrain panning to image bounds
        const maxTranslateX = (window.innerWidth * (scale - 1)) / (2 * scale);
        const maxTranslateY = (window.innerHeight * (scale - 1)) / (2 * scale);
        
        translateX = Math.max(-maxTranslateX, Math.min(maxTranslateX, translateX));
        translateY = Math.max(-maxTranslateY, Math.min(maxTranslateY, translateY));
        
        updateLightboxTransform();
        
        mouseStartX = e.clientX;
        mouseStartY = e.clientY;
    }
}, { passive: false });

document.getElementById('lightbox').addEventListener('mouseup', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        isMouseDragging = false;
        lightbox.style.cursor = scale > 1 ? 'grab' : 'default';
    }
}, { passive: true });

document.getElementById('lightbox').addEventListener('mouseleave', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block') {
        isMouseDragging = false;
        lightbox.style.cursor = 'default';
    }
}, { passive: true });

function updateLightboxTransform() {
    const content = document.querySelector('.lightbox-content');
    const lightbox = document.getElementById('lightbox');
    
    if (content) {
        content.style.transform = `translate(-50%, -50%) scale(${scale}) translate(${translateX}px, ${translateY}px)`;
    }
    
    // Update cursor based on zoom level
    if (lightbox && !isMouseDragging) {
        lightbox.style.cursor = scale > 1 ? 'grab' : 'default';
    }
}

// Double tap to zoom in/out
let lastTap = 0;
let doubleTapTimeout = null;

document.getElementById('lightbox').addEventListener('touchend', function(e) {
    const lightbox = document.getElementById('lightbox');
    if (lightbox.style.display === 'block' && e.touches.length === 0 && !isPinching && !isPanning) {
        // Check if the tap was on navigation buttons
        if (e.target.closest('.lightbox-close, .lightbox-nav, .lightbox-prev, .lightbox-next, .lightbox-info')) {
            return; // Don't trigger double-tap zoom for navigation elements
        }
        
        const currentTime = new Date().getTime();
        const tapLength = currentTime - lastTap;
        
        if (tapLength < 300 && tapLength > 0) {
            // Double tap detected on image/video area only
            e.preventDefault();
            
            if (scale === 1) {
                // Zoom in to 2x
                scale = 2;
                // Center zoom on tap location if available
                if (e.changedTouches && e.changedTouches[0]) {
                    const rect = lightbox.getBoundingClientRect();
                    const tapX = e.changedTouches[0].clientX - rect.left - rect.width / 2;
                    const tapY = e.changedTouches[0].clientY - rect.top - rect.height / 2;
                    translateX = -tapX / 2;
                    translateY = -tapY / 2;
                }
            } else {
                // Reset zoom
                scale = 1;
                translateX = 0;
                translateY = 0;
            }
            
            updateLightboxTransform();
            
            // Clear timeout to prevent single tap action
            if (doubleTapTimeout) {
                clearTimeout(doubleTapTimeout);
                doubleTapTimeout = null;
            }
        } else {
            // Single tap - set timeout for potential double tap
            doubleTapTimeout = setTimeout(() => {
                doubleTapTimeout = null;
            }, 300);
        }
        
        lastTap = currentTime;
    }
}, { passive: false });

// Close lightbox when clicking outside content (only left-click)
document.getElementById('lightbox').addEventListener('click', (e) => {
    if (e.target.id === 'lightbox') {
        closeLightbox();
    }
});

// Simple photo loading - load all photos with priority for visible ones
function loadAllPhotos() {
    // Initialize or reset the IntersectionObserver
    if (photoObserver) {
        try { photoObserver.disconnect(); } catch {}
    }
    photoObserver = new IntersectionObserver((entries, observer) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                const el = entry.target;
                const index = parseInt(el.getAttribute('data-index'), 10);
                if (!Number.isNaN(index)) {
                    loadPhoto(el, index);
                    observer.unobserve(el);
                }
            }
        });
    }, {
        root: null,
        rootMargin: '600px 0px', // start loading a bit before entering viewport
        threshold: 0.01
    });
    
    // Observe all photo items that are not yet loaded
    const photoItems = document.querySelectorAll('.photo-item');
    photoItems.forEach((photoItem, index) => {
        if (!loadedPhotos.has(index)) {
            photoObserver.observe(photoItem);
        }
    });
}

async function loadPhoto(photoItem, index) {
    if (loadedPhotos.has(index) || index >= photos.length) return;
    
    const photo = photos[index];
    const imageUrl = `${API_BASE_URL}/api/photos/${photo.filename}`;
    const thumbnailUrl = photo.hasThumbnail ? 
        `${API_BASE_URL}/api/thumbnails/${photo.filename}` : 
        imageUrl;
    
    loadedPhotos.add(index);
    
    if (photo.type === 'image') {
        const placeholder = photoItem.querySelector('img');
        const spinner = photoItem.querySelector('.loading-spinner');
        
        try {
            // Try to load thumbnail first with authentication
            let blobUrl;
            try {
                const response = await fetch(thumbnailUrl, {
                    headers: {
                        'X-Session-Token': sessionToken || ''
                    }
                });
                if (response.ok) {
                    const blob = await response.blob();
                    blobUrl = URL.createObjectURL(blob);
                } else {
                    console.log(`Thumbnail failed with status ${response.status} for ${photo.filename}`);
                }
            } catch (error) {
                console.log(`Thumbnail fetch error for ${photo.filename}:`, error.message);
            }
            
            // If thumbnail failed, try original image
            if (!blobUrl && thumbnailUrl !== imageUrl) {
                try {
                    const response = await fetch(imageUrl, {
                        headers: {
                            'X-Session-Token': sessionToken || ''
                        }
                    });
                    if (response.ok) {
                        const blob = await response.blob();
                        blobUrl = URL.createObjectURL(blob);
                    } else {
                        console.log(`Original image failed with status ${response.status} for ${photo.filename}`);
                    }
                } catch (error) {
                    console.log(`Original image fetch error for ${photo.filename}:`, error.message);
                }
            }
            
            if (blobUrl) {
                if (placeholder) {
                    placeholder.src = blobUrl;
                    placeholder.classList.add('loaded');
                } else {
                    // Fallback if structure changed
                    photoItem.innerHTML = `<img src="${blobUrl}" alt="Photo" class="loaded" loading="lazy" decoding="async">`;
                }
                if (spinner) spinner.remove();
                photoItem.classList.remove('loading');
            } else {
                throw new Error('Failed to load image');
            }
        } catch (error) {
            console.error('Error loading photo:', error);
            photoItem.innerHTML = '<div style="display: flex; align-items: center; justify-content: center; color: rgba(255,255,255,0.5); font-size: 0.8rem;">Failed to load</div>';
            photoItem.classList.remove('loading');
        }
    } else {
        // For videos - try thumbnail first for better performance, then fall back to full video if needed
        const spinner = photoItem.querySelector('.loading-spinner');
        
        try {
            // Try to load thumbnail first with authentication (for grid view)
            let blobUrl;
            if (photo.hasThumbnail) {
                try {
                    const thumbResponse = await fetch(thumbnailUrl, {
                        headers: {
                            'X-Session-Token': sessionToken || ''
                        }
                    });
                    if (thumbResponse.ok) {
                        const thumbBlob = await thumbResponse.blob();
                        blobUrl = URL.createObjectURL(thumbBlob);
                        
                        // Create an img element for video thumbnail in grid view
                        const img = document.createElement('img');
                        img.src = blobUrl;
                        img.alt = 'Video thumbnail';
                        img.className = 'loaded';
                        img.loading = 'lazy';
                        img.decoding = 'async';
                        
                        // Clear spinner and replace content with thumbnail
                        photoItem.innerHTML = '';
                        photoItem.appendChild(img);
                        
                        // Add play button overlay for videos
                        const playButton = document.createElement('div');
                        playButton.className = 'play-button';
                        playButton.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
                        photoItem.appendChild(playButton);
                        photoItem.classList.remove('loading');
                        return; // Success - exit early
                    }
                } catch (error) {
                    console.log('Video thumbnail failed, trying full video for preview');
                }
            }
            
            // Fallback: load actual video with limited preload for grid preview
            const response = await fetch(imageUrl, {
                headers: {
                    'X-Session-Token': sessionToken || ''
                }
            });
            
            if (response.ok) {
                const blob = await response.blob();
                blobUrl = URL.createObjectURL(blob);
                
                const video = document.createElement('video');
                video.src = blobUrl;
                video.muted = true;
                video.preload = 'metadata'; // Only load metadata for grid view
                video.className = 'loaded';
                
                video.onloadedmetadata = () => {
                    // Clear spinner and replace content with the video element
                    photoItem.innerHTML = '';
                    photoItem.appendChild(video);
                    // Add play button overlay for videos
                    const playButton = document.createElement('div');
                    playButton.className = 'play-button';
                    playButton.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
                    photoItem.appendChild(playButton);
                    photoItem.classList.remove('loading');
                };
                
                video.onerror = () => {
                    photoItem.innerHTML = '<div style="display: flex; align-items: center; justify-content: center; color: rgba(255,255,255,0.5); font-size: 0.8rem;">Failed to load video</div>';
                    photoItem.classList.remove('loading');
                };
            } else {
                throw new Error(`Failed to load video: ${response.status}`);
            }
        } catch (error) {
            console.error('Error loading video:', error);
            photoItem.innerHTML = '<div style="display: flex; align-items: center; justify-content: center; color: rgba(255,255,255,0.5); font-size: 0.8rem;">Failed to load video</div>';
            photoItem.classList.remove('loading');
        }
    }
}


// Preload images around current lightbox image
async function preloadAroundIndex(centerIndex) {
    const preloadRange = 2; // Preload 2 images before and after
    const start = Math.max(0, centerIndex - preloadRange);
    const end = Math.min(photos.length - 1, centerIndex + preloadRange);
    
    // Use requestIdleCallback for non-blocking preloading
    const preloadNext = async (index) => {
        if (index > end) return;
        
        const photo = photos[index];
        if (!photo) return;
        
        const imageUrl = `${API_BASE_URL}/api/photos/${photo.filename}`;
        
        // Preload full resolution image for lightbox using authenticated fetch
        if (photo.type === 'image') {
            try {
                const response = await fetch(imageUrl, {
                    headers: {
                        'X-Session-Token': sessionToken || ''
                    }
                });
                
                if (response.ok) {
                    // Just fetch to cache, don't need to create blob URL for preloading
                    await response.blob();
                }
            } catch (error) {
                console.log(`Preload failed for ${photo.filename}:`, error);
            }
        }
        
        // Continue preloading next image
        if (window.requestIdleCallback) {
            requestIdleCallback(() => preloadNext(index + 1), { timeout: 500 });
        } else {
            setTimeout(() => preloadNext(index + 1), 50);
        }
    };
    
    preloadNext(start);
}

// Performance optimizations
function debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
        const later = () => {
            clearTimeout(timeout);
            func(...args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}

// Throttle scroll events
function throttle(func, limit) {
    let inThrottle;
    return function() {
        const args = arguments;
        const context = this;
        if (!inThrottle) {
            func.apply(context, args);
            inThrottle = true;
            setTimeout(() => inThrottle = false, limit);
        }
    }
}

// Add resize handler to reload visible photos
window.addEventListener('resize', debounce(() => {
    if (photos.length > 0) {
        loadAllPhotos();
    }
}, 250));

// Add elegant entrance animation
window.addEventListener('load', () => {
    document.querySelector('.main-container').style.animation = 'fadeInUp 1s ease-out';
});

// Memory management - cleanup when page unloads
window.addEventListener('beforeunload', () => {
    loadedPhotos.clear();
});

// Detect mobile devices
function isMobileDevice() {
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) || 
           window.innerWidth <= 768;
}

// Download all photos as ZIP
async function downloadAllPhotos() {
    const downloadBtn = document.getElementById('downloadAllBtn');
    const downloadStatus = document.getElementById('downloadStatus');
    const isMobile = isMobileDevice();
    
    try {
        // Disable button and show loading state
        downloadBtn.disabled = true;
        downloadBtn.innerHTML = `
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" style="animation: spinGlobal 1s linear infinite;">
                <path d="M12,4V2A10,10 0 0,0 2,12H4A8,8 0 0,1 12,4Z" />
            </svg>
            <span class="btn-text">
                <span class="btn-label">Preparing Download...</span>
                ${cachedZipSizeText ? `<span class=\"btn-subtitle\">${cachedZipSizeText}</span>` : ''}
            </span>
        `;
        
        downloadStatus.style.display = 'block';
        downloadStatus.className = 'download-status';
        downloadStatus.textContent = isMobile ? 'Preparing photos for mobile download...' : 'Preparing your photos for download...';
        
        // Check if there are photos to download
        if (photos.length === 0) {
            throw new Error('No photos available to download');
        }
        
        // Make request to download endpoint with mobile-optimized settings
        console.log(`Initiating ZIP download request (Mobile: ${isMobile})...`);
        
        const controller = new AbortController();
        // Longer timeout for mobile due to potentially slower connections
        const timeoutMs = isMobile ? 300000 : 120000; // 5 minutes mobile, 2 minutes desktop
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        
        const fetchOptions = {
            method: 'GET',
            headers: {
                'X-Session-Token': sessionToken || '',
                'User-Agent': navigator.userAgent
            },
            signal: controller.signal
        };
        
        // Add mobile-specific optimizations
        if (isMobile) {
            fetchOptions.cache = 'no-cache';
            fetchOptions.redirect = 'follow';
        }
        
        const response = await fetch(`${API_BASE_URL}/api/download-all`, fetchOptions);
        
        clearTimeout(timeoutId);
        
        console.log(`ZIP download response status: ${response.status}`);
        
        if (!response.ok) {
            let errorMessage = `HTTP ${response.status}`;
            try {
                const error = await response.json();
                errorMessage = error.error || errorMessage;
            } catch (e) {
                console.warn('Could not parse error response:', e);
            }
            
            // Handle specific status codes
            if (response.status === 401) {
                errorMessage = 'Authentication failed. Please refresh and try again.';
            } else if (response.status === 404) {
                errorMessage = 'No photos available for download.';
            } else if (response.status === 500) {
                errorMessage = 'Server error. Please try again in a few moments.';
            }
            
            throw new Error(errorMessage);
        }
        
        // Get the filename from the response headers
        const contentDisposition = response.headers.get('Content-Disposition');
        let filename = 'Wedding_Photos.zip';
        if (contentDisposition) {
            const filenameMatch = contentDisposition.match(/filename="([^"]+)"/);
            if (filenameMatch) {
                filename = filenameMatch[1];
            }
        }
        
        // Try to show size from headers if available
        const sizeHeader = response.headers.get('Content-Length') || response.headers.get('content-length');
        if (sizeHeader) {
            const sizeText = formatBytes(parseInt(sizeHeader, 10));
            if (sizeText) {
                cachedZipSizeText = `Size: ${sizeText}`;
                downloadBtn.innerHTML = `
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" style="animation: spinGlobal 1s linear infinite;">
                        <path d="M12,4V2A10,10 0 0,0 2,12H4A8,8 0 0,1 12,4Z" />
                    </svg>
                    <span class=\"btn-text\">
                        <span class=\"btn-label\">Preparing Download...</span>
                        <span class=\"btn-subtitle\">${cachedZipSizeText}</span>
                    </span>
                `;
            }
        }

        // Create blob from response
        console.log('Creating blob from response...');
        const blob = await response.blob();
        console.log(`Blob size: ${(blob.size / 1024 / 1024).toFixed(2)} MB`);
        
        if (blob.size === 0) {
            throw new Error('Downloaded file is empty. Please try again.');
        }
        
        // Create download link and trigger download with mobile-specific handling
        const url = window.URL.createObjectURL(blob);
        
        if (isMobile) {
            // Mobile-specific download handling
            console.log(`Triggering mobile download of ${filename}`);
            
            try {
                // Create a temporary link for mobile download
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                a.style.display = 'none';
                a.target = '_self'; // Changed from _blank to prevent double download
                
                document.body.appendChild(a);
                
                // Single click event for mobile
                a.click();
                
                // Cleanup after delay for mobile
                setTimeout(() => {
                    window.URL.revokeObjectURL(url);
                    if (document.body.contains(a)) {
                        document.body.removeChild(a);
                    }
                }, 1000);
                
            } catch (mobileError) {
                console.error('Mobile download method failed:', mobileError);
                // Simple fallback - just use standard click
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                setTimeout(() => {
                    window.URL.revokeObjectURL(url);
                    if (document.body.contains(a)) {
                        document.body.removeChild(a);
                    }
                }, 100);
            }
        } else {
            // Desktop download handling
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            a.style.display = 'none';
            document.body.appendChild(a);
            
            // Trigger download
            console.log(`Triggering desktop download of ${filename}`);
            a.click();
            
            // Cleanup after a short delay to ensure download starts
            setTimeout(() => {
                window.URL.revokeObjectURL(url);
                document.body.removeChild(a);
            }, 100);
        }
        
        // Show success message
        downloadStatus.className = 'download-status success';
        downloadStatus.textContent = `Successfully downloaded ${photos.length} photos as ${filename}!`;
        console.log('ZIP download completed successfully');
        
        // Hide status after delay
        setTimeout(() => {
            downloadStatus.style.display = 'none';
        }, 5000);
        
    } catch (error) {
        console.error('Download error:', error);
        
        let errorMessage = error.message;
        
        // Handle specific error types
        if (error.name === 'AbortError') {
            errorMessage = isMobile ? 'Download timed out. Mobile downloads may take longer - please ensure stable connection.' : 'Download timed out. Please try again.';
        } else if (error.message === 'Failed to fetch') {
            if (isMobile) {
                errorMessage = 'Mobile network error. Try using Wi-Fi or refresh and try again.';
            } else {
                errorMessage = 'Network error. Please check your connection and try again.';
            }
        }
        
        downloadStatus.className = 'download-status error';
        downloadStatus.textContent = `Download failed: ${errorMessage}`;
        
        // For mobile devices, offer alternative download method
        if (isMobile && (error.message === 'Failed to fetch' || error.name === 'AbortError')) {
            setTimeout(() => {
                downloadStatus.className = 'download-status';
                downloadStatus.innerHTML = `
                    Download failed. <br>
                    <a href="${API_BASE_URL}/api/download-all" 
                       target="_blank" 
                       style="color: rgb(252, 155, 187); text-decoration: underline;"
                       onclick="this.style.pointerEvents='none'; this.textContent='Opening download...'">
                       Try direct download link
                    </a>
                `;
            }, 3000);
        }
        
        // Show debugging info in console for production troubleshooting
        console.log('Download debugging info:', {
            sessionToken: sessionToken ? 'present' : 'missing',
            photosCount: photos.length,
            baseUrl: API_BASE_URL,
            isMobile: isMobile,
            userAgent: navigator.userAgent,
            timestamp: new Date().toISOString()
        });
        
        // Hide status after delay
        setTimeout(() => {
            downloadStatus.style.display = 'none';
        }, 8000); // Longer delay for error messages
    } finally {
        // Re-enable button and show size subtitle if known
        downloadBtn.disabled = false;
        downloadBtn.innerHTML = `
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
            </svg>
            <span class="btn-text">
                <span class="btn-label">Download All Photos</span>
                ${cachedZipSizeText ? `<span class=\"btn-subtitle\">${cachedZipSizeText}</span>` : ''}
            </span>
        `;
    }
}

// Initialize sort controls
function initializeSortControls() {
    const sortSelect = document.getElementById('sortBy');
    
    if (sortSelect) {
        sortSelect.value = currentSortOption;
    }
}

// Initialize gallery when DOM is loaded
document.addEventListener('DOMContentLoaded', async () => {
    // Load app configuration first (branding, theming)
    await loadAppConfig();

    // Initialize sort controls
    initializeSortControls();

    // Check authentication status
    if (await checkAuthentication()) {
        // User is already authenticated, load gallery
        loadPhotos();
    }

    // Set up authentication form handler
    const authForm = document.getElementById('authForm');
    if (authForm) {
        authForm.addEventListener('submit', handleAuthSubmit);
    }

    // Enable context menu on lightbox images and videos for download/save functionality
    const lightboxImage = document.getElementById('lightboxImage');
    const lightboxVideo = document.getElementById('lightboxVideo');

    if (lightboxImage) {
        lightboxImage.addEventListener('contextmenu', function(e) {
            // Allow default context menu behavior for images
            e.stopPropagation();
        });
    }

    if (lightboxVideo) {
        lightboxVideo.addEventListener('contextmenu', function(e) {
            // Allow default context menu behavior for videos
            e.stopPropagation();
        });
    }

    // Initialize stats display (shows 0/0 until photos are loaded)
    updateMediaStats();

    // Try to show ZIP size subtitle in the download button
    updateDownloadButtonSize();
});