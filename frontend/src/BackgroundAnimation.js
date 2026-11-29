const initBackgroundAnimation = () => {
    const canvas = document.getElementById('canvas');
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d');

    const setCanvasSize = () => {
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
    };
    setCanvasSize();
    window.addEventListener('resize', setCanvasSize);

    const config = {
        particleCount: 140,
        connectionDistance: 170,
        particleRadius: 1.5,
        speed: 0.3,
        lineWidth: 1,
        primaryColor: [180, 180, 180],
        secondaryColor: [160, 160, 160], 
        lockedNodes: Math.floor(Math.random() * 8) + 6,
        nodeSize: 3,
        pulseSpeed: 0.02
    };

    class Particle {
        constructor(isLockedNode = false) {
            this.isLockedNode = isLockedNode;
            this.pulsePhase = Math.random() * Math.PI * 2;
            this.connections = 0;
            this.reset();
        }

        reset() {
            this.x = Math.random() * canvas.width;
            this.y = Math.random() * canvas.height;
            this.speedX = (Math.random() - 0.5) * config.speed;
            this.speedY = (Math.random() - 0.5) * config.speed;
            this.life = Math.random() * 100;
            
            if (this.isLockedNode) {
                this.size = config.nodeSize;
                this.speedX *= 0.5;
                this.speedY *= 0.5;
            } else {
                this.size = Math.random() * 1 + 0.3;
            }
        }

        update() {
            if (this.isLockedNode) {
                this.pulsePhase += config.pulseSpeed;
                if (this.pulsePhase > Math.PI * 2) this.pulsePhase = 0;
            }
            
            this.x += this.speedX;
            this.y += this.speedY;
            this.life += 0.1;

            if (this.x < 0 || this.x > canvas.width) this.speedX *= -1;
            if (this.y < 0 || this.y > canvas.height) this.speedY *= -1;

            if (!this.isLockedNode && this.life > 100) this.reset();
            
            this.connections = 0;
        }

        draw() {
            ctx.beginPath();
            
            if (this.isLockedNode) {
                const pulseSize = this.size + Math.sin(this.pulsePhase) * 1;
                ctx.arc(this.x, this.y, pulseSize, 0, Math.PI * 2);
                
                ctx.fillStyle = 'rgba(180, 180, 180, 0.8)';
                
                ctx.strokeStyle = 'rgba(180, 180, 180, 0.7)';
                ctx.lineWidth = 0.8;
                ctx.stroke();
            } else {
                ctx.arc(this.x, this.y, this.size, 0, Math.PI * 2);
                ctx.fillStyle = 'rgba(160, 160, 160, 0.6)';
            }
            
            ctx.closePath();
            ctx.fill();
        }
    }

    let particles = [];
    function createParticles() {
        particles = [];
        
        for (let i = 0; i < config.lockedNodes; i++) {
            particles.push(new Particle(true));
        }
        
        for (let i = 0; i < config.particleCount - config.lockedNodes; i++) {
            particles.push(new Particle(false));
        }
    }

    createParticles();

    function animate() {
        requestAnimationFrame(animate);
        
        ctx.fillStyle = 'rgb(0, 0, 0)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        
        connectParticles();
        
        particles.forEach(particle => {
            particle.update();
            particle.draw();
        });
    }

    function distanceBetween(p1, p2) {
        return Math.hypot(p1.x - p2.x, p1.y - p2.y);
    }

    function strokeLine(from, to) {
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
    }

    // Bright links between the "locked" nodes that form the vault outline.
    function connectLockedNodes() {
        const maxDistance = config.connectionDistance * 1.5;
        for (let i = 0; i < config.lockedNodes; i++) {
            for (let j = i + 1; j < config.lockedNodes; j++) {
                const p1 = particles[i];
                const p2 = particles[j];
                const distance = distanceBetween(p1, p2);
                if (distance >= maxDistance) continue;

                const opacity = 1 - (distance / maxDistance);
                ctx.strokeStyle = `rgba(180, 180, 180, ${opacity * 0.7})`;
                ctx.lineWidth = config.lineWidth * 1.2;
                strokeLine(p1, p2);

                p1.connections++;
                p2.connections++;
            }
        }
    }

    function drawConnection(p1, p2, distance) {
        const opacity = 1 - (distance / config.connectionDistance);
        if (p1.isLockedNode || p2.isLockedNode) {
            ctx.strokeStyle = `rgba(180, 180, 180, ${opacity * 0.5})`;
            ctx.lineWidth = config.lineWidth;
        } else {
            ctx.strokeStyle = `rgba(160, 160, 160, ${opacity * 0.2})`;
            ctx.lineWidth = config.lineWidth * 0.7;
        }

        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);

        // Occasionally draw a jagged "circuit" line instead of a straight one.
        if (Math.random() > 0.7 && !(p1.isLockedNode && p2.isLockedNode)) {
            const segments = Math.floor(Math.random() * 2) + 1;
            for (let s = 0; s < segments; s++) {
                const ratio = (s + 1) / (segments + 1);
                const offset = (Math.random() - 0.5) * 15;
                ctx.lineTo(
                    p1.x + (p2.x - p1.x) * ratio + offset,
                    p1.y + (p2.y - p1.y) * ratio + offset
                );
            }
        }

        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();

        p1.connections++;
        p2.connections++;
    }

    function connectNearbyParticles() {
        for (let i = 0; i < particles.length; i++) {
            if (particles[i].connections > 5) continue;

            for (let j = i + 1; j < particles.length; j++) {
                if (particles[j].connections > 5) continue;

                const distance = distanceBetween(particles[i], particles[j]);
                if (distance < config.connectionDistance) {
                    drawConnection(particles[i], particles[j], distance);
                }
            }
        }
    }

    function findClosestLockedNode(index) {
        const p1 = particles[index];
        let closest = -1;
        let minDist = Infinity;
        for (let j = 0; j < config.lockedNodes; j++) {
            if (j === index) continue;
            const dist = distanceBetween(p1, particles[j]);
            if (dist < minDist && dist < config.connectionDistance * 1.5) {
                minDist = dist;
                closest = j;
            }
        }
        return closest;
    }

    // Small dots travelling between neighbouring locked nodes.
    function drawDataPulses() {
        for (let i = 0; i < 3; i++) {
            const idx1 = Math.floor(Math.random() * config.lockedNodes);
            if (idx1 < 0 || idx1 >= particles.length || !particles[idx1].isLockedNode) continue;

            const closest = findClosestLockedNode(idx1);
            if (closest < 0) continue;

            const p1 = particles[idx1];
            const p2 = particles[closest];
            const pos = ((Date.now() * 0.001 * 2) % 1);

            ctx.beginPath();
            ctx.arc(p1.x + (p2.x - p1.x) * pos, p1.y + (p2.y - p1.y) * pos, 1.5, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(200, 200, 200, 0.8)';
            ctx.fill();
        }
    }

    function connectParticles() {
        connectLockedNodes();
        connectNearbyParticles();
        drawDataPulses();
    }

    animate();
};

export default initBackgroundAnimation; 