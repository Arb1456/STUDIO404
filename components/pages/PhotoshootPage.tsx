'use client';
import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence, useScroll, useTransform } from 'framer-motion';
import { ArrowLeft, ArrowRight, Check, Camera, Star, ArrowDown, X, Clock, DollarSign, Users } from 'lucide-react';
import { cloudinaryUrl } from '@/lib/cloudinary';
import { Reveal } from '@/components/ui/Reveal';
import { Button } from '@/components/ui/Button';
import Link from 'next/link';
import Footer from '@/components/layout/Footer';
import { newEventId, trackBookingClick, trackLead } from '@/lib/tracking';
import { openCalendar } from '@/lib/attribution';
import { bookingUrl } from '@/lib/booking';
import { STANDARD_PACKAGE, SESSION_ADDONS, formatDeposit, includedPeopleText, type SessionTypeRules } from '@/lib/session-package';
import { SESSION_CALENDARS } from '@/lib/session-invoice';
import { isHolidaySeason, HOLIDAY_OFFERS, HOLIDAY_HERO_IMAGE, HOLIDAY_ROUTES } from '@/lib/holiday';

interface SessionType {
    id: string;
    title: string;
    /** Optional grid-card label when it should differ from `title`. */
    cardTitle?: string;
    price: number;
    description: string;
    image: string;
    duration: string;
    photoCount: number;
    galleryCount: number;
    calendarUrl: string;
    /** GHL calendar id: people included + pets come from SESSION_CALENDARS (lib/session-invoice.ts). */
    calendarId?: string;
    /** When set, the grid card goes to this landing page instead of opening the detail panel. */
    landingUrl?: string;
}

// Helper to generate session image URL
/** Christmas client examples added to the end of a session's photo strip (real clients on the set; André OK'd client photos). */
const CHRISTMAS_EXAMPLES: Record<string, { id: string; alt: string }[]> = {
    family: [
        { id: 'HOLIDAY-2026-MINI1-5', alt: 'Family of five on the 2026 Christmas set' },
        { id: 'HOLIDAY-2026-MINI1-7', alt: 'Mother and three girls with gifts on the Christmas set' },
        { id: 'HOLIDAY-2026-MINI1-1', alt: 'Parents and baby in Santa hats on the Christmas set' },
    ],
    couple: [{ id: 'HOLIDAY-SET-KHEY', alt: 'Couple in matching red plaid pyjamas on the Christmas set' }],
};

const getSessionImg = (folderName: string, index: number = 1) => {
    const paddedIndex = index.toString().padStart(2, '0');
    const folder = `${folderName.toUpperCase()}-SESSION`;
    const filename = `${folder}-${paddedIndex}`;
    // Public ID is just the filename, e.g. MATERNITY-SESSION-01
    return cloudinaryUrl(filename);
};

// ============================================
// PHOTOSHOOT CALENDAR URLs
// ============================================
// Holiday sessions lead the grid while the season is active.
// Explicit placeholder image so the grid's onError handler doesn't hide them
// before real Christmas-set photos are uploaded. galleryCount 0 = no portfolio strip yet.
const HOLIDAY_SESSIONS: SessionType[] = isHolidaySeason()
    ? [HOLIDAY_OFFERS.mini, HOLIDAY_OFFERS.full].map((o) => ({
        id: o.id,
        title: o.title,
        cardTitle: 'cardTitle' in o ? o.cardTitle : undefined,
        price: o.price,
        description: o.description,
        image: o === HOLIDAY_OFFERS.mini ? HOLIDAY_HERO_IMAGE.miniCard : HOLIDAY_HERO_IMAGE.card,
        duration: o.durationLabel,
        photoCount: o.photoCount,
        galleryCount: 0,
        calendarUrl: o.calendarUrl,
        landingUrl: o === HOLIDAY_OFFERS.mini ? HOLIDAY_ROUTES.minis : HOLIDAY_ROUTES.fullSession,
    }))
    : [];

/** Standard sessions use the shared package; holiday offers keep their own count. */
const rulesFor = (s: SessionType): SessionTypeRules | null => (s.calendarId ? SESSION_CALENDARS[s.calendarId]?.rules ?? null : null);
const peopleText = (s: SessionType) => { const r = rulesFor(s); return r ? includedPeopleText(r) : null; };
/** Add-ons a session type offers: extra people only with a set limit, pets only where allowed. */
const addonsFor = (s: SessionType) => {
    const r = rulesFor(s);
    return SESSION_ADDONS.filter((a) => (a.id === 'person' ? r?.includedPeople != null : a.id === 'pet' ? !!r?.petsAllowed : true));
};
const addonLabel = (a: (typeof SESSION_ADDONS)[number], s: SessionType) =>
    a.id === 'person' ? `Each additional person (over ${rulesFor(s)?.includedPeople})` : a.id === 'pet' ? 'Pet' : a.label;

const editCount = (s: SessionType) => (s.landingUrl ? s.photoCount : STANDARD_PACKAGE.edits);

const SESSIONS: SessionType[] = [
    // Durations = the GHL booking length (base package); add-ons can add time (André, Nov 30 2026).
    // Boudoir + Group retired; Product moves to the future Commercial section.
    ...HOLIDAY_SESSIONS,
    { id: 'portrait', title: 'Portrait', price: 225, description: 'Capture your essence with professional lighting and direction.', image: getSessionImg('portrait'), duration: '1 Hour', photoCount: 8, galleryCount: 6, calendarUrl: bookingUrl('404portrait-session'), calendarId: 'KvztVUwlUSYo3EIOqSuR' },
    { id: 'family', title: 'Family', price: 275, description: 'Timeless memories for the whole family in our spacious studio.', image: getSessionImg('family'), duration: '1.5 Hours', photoCount: 8, galleryCount: 6, calendarUrl: bookingUrl('404family-session'), calendarId: 'qAl3TeqeHSmbM3Sisf1P' },
    { id: 'couple', title: 'Couple', price: 250, description: 'Intimate and creative sessions for you and your partner.', image: getSessionImg('couple'), duration: '1 Hour', photoCount: 8, galleryCount: 6, calendarUrl: bookingUrl('404couples-session'), calendarId: '919dkHA4q01rbGZ9Ykd0' },
    { id: 'birthday', title: 'Birthday', price: 275, description: 'Celebrate another year with a fun, styled photoshoot.', image: getSessionImg('birthday'), duration: '1 Hour', photoCount: 8, galleryCount: 6, calendarUrl: bookingUrl('404birthday-session'), calendarId: 'm7sfjF4uitPwOiwgP6PU' },
    { id: 'headshot', title: 'Headshots', price: 150, description: 'Professional branding and corporate headshots.', image: getSessionImg('headshot'), duration: '45 Minutes', photoCount: 8, galleryCount: 6, calendarUrl: bookingUrl('404headshot-session'), calendarId: 'b2ZsgRNDYp1fcqodoPZu' },
    { id: 'maternity', title: 'Maternity', price: 250, description: 'Documenting the beauty of motherhood.', image: getSessionImg('maternity'), duration: '1.5 Hours', photoCount: 8, galleryCount: 6, calendarUrl: bookingUrl('404maternity-session'), calendarId: 'GSWUXn108tS992TUjrrl' },
    { id: 'newborn', title: 'Newborn', price: 300, description: 'Safe, warm, and gentle sessions for the newest additions.', image: getSessionImg('newborn'), duration: '1.5 Hours', photoCount: 8, galleryCount: 6, calendarUrl: bookingUrl('404newborn-session'), calendarId: 't0I0yxtvrHnTfBUDDT70' },
];

// Best-fit review per session type shown in the gallery testimonial card
const SESSION_REVIEWS: Record<string, { text: string; author: string; role: string }> = {
    'holiday-mini': {
        text: "I called just days before Christmas and André had a cancellation we were able to fit into! The pictures are unreal — my family and I are so happy. It was quick and easy, he had lots of great ideas and even made my dad smile, which is hard. I would 100000% go here again and again!",
        author: "A family who booked days before Christmas",
        role: "Mini Christmas Session",
    },
    'holiday': {
        text: "Andre and his team are phenomenal. They provided a great experience getting a photoshoot for me and my girlfriend in time for the holidays!",
        author: "A couple shooting before the holidays",
        role: "Holiday Couples Session",
    },
    portrait: {
        text: "I was never comfortable getting my picture taken — but Andre completely changed that. He captured exactly what I wanted from my portrait session. Super understanding, easy to work with, and the final photos blew me away. For anyone who's camera-shy, this is the place.",
        author: "Satisfied Client",
        role: "Portrait Session",
    },
    family: {
        text: "The pictures are unreal — my whole family is so happy, we've never had anything like it. Andre had so many great ideas during the session and genuinely made everyone laugh and feel at ease. I would 100000% go here again and again. Absolutely worth every penny.",
        author: "Happy Family",
        role: "Family Session",
    },
    couple: {
        text: "Andre reached out before our session to get all the details and even researched reference photos to understand what we were going for. During the shoot he was calm, patient, and incredibly professional. The whole experience felt personal and thoughtful from start to finish.",
        author: "Happy Couple",
        role: "Couples Session",
    },
    birthday: {
        text: "I had my birthday shoot here and it was honestly such a great experience. The owner was friendly, welcoming, and even offered extra props for the shoot. The studio is clean, comfortable, and has amazing energy. I highly recommend Studio 404 for anyone wanting to celebrate in style.",
        author: "Birthday Client",
        role: "Birthday Session",
    },
    headshot: {
        text: "The space was clean, professional, and perfectly set up for headshots. Andre was welcoming and provided excellent service from the moment I walked in. Everything ran smoothly and I felt confident the entire time. These are the best headshots I've ever had taken.",
        author: "Working Professional",
        role: "Headshot Session",
    },
    maternity: {
        text: "André truly made our maternity session unforgettable. He was patient, warm, and knew exactly how to make us feel relaxed and comfortable. He has a great eye for capturing beautiful, natural moments — the kind you'll treasure forever. We couldn't be happier.",
        author: "Expecting Mother",
        role: "Maternity Session",
    },
    group: {
        text: "Studio 404 handled our large group shoot seamlessly from booking to final delivery. Andre came prepared with planned poses and knew exactly how to direct and guide people of every age. Patient, kind, and incredibly organized. Highly recommend for any group.",
        author: "Satisfied Group",
        role: "Group Session",
    },
    newborn: {
        text: "From the moment we arrived, André was professional, patient, and incredibly welcoming. The studio felt warm and safe, and he knew exactly how to keep everyone — including the little ones — calm and comfortable. The photos are more beautiful than we could have imagined.",
        author: "New Parent",
        role: "Newborn Session",
    },
    boudoir: {
        text: "From start to finish, my experience was nothing short of amazing. The owners genuinely care about making your shoot a success. The space is spotless, stylish, and has an incredible energy that makes you feel confident. I'm already planning my next booking.",
        author: "Empowered Client",
        role: "Boudoir Session",
    },
    product: {
        text: "The studio has everything you need — great equipment, lots of options, and a price that's hard to beat for what you get. Andre is the best studio owner I've ever worked with. Accommodating, kind, and truly invested in making your shoot a success. Studio 404 is the place.",
        author: "Brand Photographer",
        role: "Product Session",
    },
};

const PROCESS_STEPS = [
    { title: "Booking & Planning", description: "Book your session online. We'll help you create a mood board and select the perfect outfits." },
    { title: "The Session", description: "Arrive at the studio for your shoot. Enjoy guided posing and professional lighting direction." },
    { title: "Selection", description: "Receive a digital proofing album to review all shots and make your final selections." },
    { title: "Retouching", description: "Your selected photos are meticulously edited, retouched, and reviewed for quality." },
    { title: "Delivery", description: "Receive your final, polished images via a private digital album, ready to download." }
];

// Scroll-focus helper
const FocusGridItem: React.FC<{ children: React.ReactNode; className?: string; onClick?: () => void }> = ({ children, className, onClick }) => {
    const ref = useRef<HTMLDivElement>(null);
    const [isMobile, setIsMobile] = useState(false);

    useEffect(() => {
        const checkMobile = () => setIsMobile(window.innerWidth < 1024);
        checkMobile();
        window.addEventListener('resize', checkMobile);
        return () => window.removeEventListener('resize', checkMobile);
    }, []);

    const { scrollYProgress } = useScroll({
        target: ref,
        offset: ["start end", "end start"]
    });

    const opacity = useTransform(scrollYProgress, [0.1, 0.45, 0.55, 0.9], [0.3, 1, 1, 0.3]);

    return (
        <motion.div
            ref={ref}
            style={{ opacity: isMobile ? opacity : 1 }}
            className={className}
            onClick={onClick}
        >
            {children}
        </motion.div>
    );
};

// Session Calendar Modal Component
const SessionCalendarModal: React.FC<{
    session: SessionType | null;
    isOpen: boolean;
    onClose: () => void;
}> = ({ session, isOpen, onClose }) => {

    useEffect(() => {
        if (isOpen) {
            document.body.style.overflow = 'hidden';
        } else {
            document.body.style.overflow = '';
        }
        return () => {
            document.body.style.overflow = '';
        };
    }, [isOpen]);

    useEffect(() => {
        const handleEscape = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && isOpen) {
                onClose();
            }
        };
        window.addEventListener('keydown', handleEscape);
        return () => window.removeEventListener('keydown', handleEscape);
    }, [isOpen, onClose]);

    if (!session) return null;

    const handleContinueToBooking = () => {
        trackBookingClick(`${session.title} Session`, session.price);
        openCalendar(session.calendarUrl);
    };

    return (
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="fixed inset-0 z-[100] flex items-center justify-center p-4"
                    role="dialog"
                    aria-modal="true"
                    aria-label={`Book ${session.title} Session`}
                >
                    {/* Backdrop */}
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="absolute inset-0 bg-charcoal/90 backdrop-blur-md"
                        onClick={onClose}
                    />

                    {/* Modal Content */}
                    <motion.div
                        initial={{ opacity: 0, y: 40, scale: 0.95 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: 40, scale: 0.95 }}
                        transition={{ type: "spring", damping: 30, stiffness: 300 }}
                        className="relative z-10 bg-cream rounded-2xl w-full max-w-lg overflow-hidden shadow-2xl"
                    >
                        {/* Header */}
                        <div className="border-b border-charcoal/10 px-6 py-5">
                            <div className="flex items-center justify-between">
                                <div>
                                    <h2 className="font-serif text-2xl md:text-3xl">
                                        Book {session.title} Session
                                    </h2>
                                    <p className="text-sm text-charcoal/60 mt-1">
                                        Professional photography session
                                    </p>
                                </div>
                                <button
                                    onClick={onClose}
                                    className="p-2 hover:bg-charcoal/5 rounded-full transition-colors"
                                    aria-label="Close booking modal"
                                >
                                    <X size={24} />
                                </button>
                            </div>
                        </div>

                        {/* Session Summary */}
                        <div className="px-6 py-6 bg-charcoal/[0.02]">
                            <div className="bg-white rounded-xl p-5 border border-charcoal/10">
                                <h3 className="font-serif text-xl mb-4">
                                    {session.title} Session
                                </h3>

                                <div className="space-y-3 mb-5">
                                    <div className="flex items-center gap-3 text-charcoal/70">
                                        <Clock size={18} />
                                        <span>{session.duration}</span>
                                    </div>
                                    <div className="flex items-center gap-3 text-charcoal/70">
                                        <Camera size={18} />
                                        <span>{editCount(session)} retouched images included</span>
                                    </div>
                                    {rulesFor(session)?.includedPeople != null && (
                                        <div className="flex items-center gap-3 text-charcoal/70">
                                            <Users size={18} />
                                            <span>{rulesFor(session)!.includedPeople === 1 ? '1 person' : `Up to ${rulesFor(session)!.includedPeople} people`} included</span>
                                        </div>
                                    )}
                                    <div className="flex items-center gap-3 text-charcoal/70">
                                        <DollarSign size={18} />
                                        <span>Starting at <strong className="text-charcoal">${session.price} CAD</strong></span>
                                    </div>
                                </div>

                                <div className="bg-cream/50 rounded-lg p-3 mb-5">
                                    <p className="text-sm text-charcoal/70">
                                        <strong className="text-charcoal">30% deposit ({formatDeposit(session.price)})</strong> to secure your booking
                                    </p>
                                    <p className="text-xs text-charcoal/50 mt-1">
                                        Add-ons and details confirmed after booking
                                    </p>
                                </div>

                                <button
                                    onClick={handleContinueToBooking}
                                    className="
                                        w-full flex items-center justify-center gap-3
                                        bg-charcoal text-cream py-4 px-6 rounded-full
                                        font-sans text-sm uppercase tracking-widest
                                        hover:bg-charcoal/90 transition-colors
                                        group
                                    "
                                >
                                    <span>Reserve Your Date</span>
                                    <ArrowRight size={16} className="group-hover:translate-x-1 transition-transform" />
                                </button>

                                <p className="text-xs text-center text-charcoal/40 mt-3">
                                    Opens our secure booking calendar
                                </p>
                            </div>
                        </div>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>
    );
};

const PhotoshootContactForm: React.FC = () => {
    const [formState, setFormState] = useState<'idle' | 'sending' | 'success' | 'error'>('idle');

    const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        setFormState('sending');
        const data = new FormData(e.currentTarget);
        try {
            const eventId = newEventId();
            const source = 'Photoshoot Page — Have Questions Form';
            const res = await fetch('/api/contact', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: data.get('name'),
                    email: data.get('email'),
                    message: data.get('message'),
                    source,
                    eventId,
                }),
            });
            if (res.ok) trackLead(source, eventId);
            setFormState(res.ok ? 'success' : 'error');
        } catch {
            setFormState('error');
        }
    };

    if (formState === 'success') {
        return (
            <div className="text-center py-12">
                <p className="font-serif text-2xl mb-2">Message sent.</p>
                <p className="text-charcoal/50 text-sm">We&apos;ll be in touch shortly.</p>
            </div>
        );
    }

    return (
        <form className="space-y-6" onSubmit={handleSubmit}>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-2">
                    <label className="text-xs uppercase tracking-widest text-charcoal/50">Full Name</label>
                    <input name="name" type="text" required className="w-full bg-cream border-b border-charcoal/10 p-3 focus:border-charcoal outline-none transition-colors" placeholder="Jane Doe" />
                </div>
                <div className="space-y-2">
                    <label className="text-xs uppercase tracking-widest text-charcoal/50">Email Address</label>
                    <input name="email" type="email" required className="w-full bg-cream border-b border-charcoal/10 p-3 focus:border-charcoal outline-none transition-colors" placeholder="jane@example.com" />
                </div>
            </div>
            <div className="space-y-2">
                <label className="text-xs uppercase tracking-widest text-charcoal/50">Message</label>
                <textarea name="message" required className="w-full bg-cream border-b border-charcoal/10 p-3 h-32 focus:border-charcoal outline-none transition-colors resize-none" placeholder="Tell us about what you have in mind..." />
            </div>
            {formState === 'error' && (
                <p className="text-sm text-red-600 text-center">Something went wrong — please try again or email us directly.</p>
            )}
            <div className="flex justify-center pt-4">
                <Button className="min-w-[200px]" disabled={formState === 'sending'}>
                    {formState === 'sending' ? 'Sending…' : 'Get In Touch'}
                </Button>
            </div>
        </form>
    );
};

const PhotoshootPage: React.FC = () => {
    const [selectedSession, setSelectedSession] = useState<SessionType | null>(null);
    const [calendarSession, setCalendarSession] = useState<SessionType | null>(null);
    const [isCalendarOpen, setIsCalendarOpen] = useState(false);
    const detailRef = useRef<HTMLDivElement>(null);


    const handleSessionClick = (session: SessionType) => {
        // Holiday cards go to their own landing pages (dates, set photos, FAQ, booking).
        // The card's own <Link> navigates; nothing to do here.
        if (session.landingUrl) return;
        setSelectedSession(session);
        setTimeout(() => {
            detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 100);
    };

    const handleBack = () => {
        setSelectedSession(null);
    };

    const handleOpenCalendar = (session: SessionType) => {
        setCalendarSession(session);
        setIsCalendarOpen(true);
    };

    const handleCloseCalendar = () => {
        setIsCalendarOpen(false);
    };

    return (
        <div className="min-h-screen pb-32">
            {/* Hero Section */}
            <section className="relative px-6 pt-32 pb-20 md:pt-48 md:pb-32 max-w-7xl mx-auto">
                <div className="max-w-3xl">
                    <Reveal>
                        <h5 className="text-xs font-bold tracking-widest uppercase mb-4 text-charcoal/60">
                            Studio 404 Services
                        </h5>
                    </Reveal>
                    <Reveal delay={0.1}>
                        <h1 className="font-serif text-5xl md:text-7xl lg:text-8xl text-charcoal leading-[0.9] mb-8">
                            Book a <span className="italic">Photoshoot</span>
                        </h1>
                    </Reveal>
                    <Reveal delay={0.2}>
                        <p className="text-lg md:text-xl text-charcoal/80 max-w-xl mb-10 leading-relaxed">
                            Professional photography, guided every step of the way by our in-house photographer.
                            No experience required. We provide the space, the gear, and the vision.
                        </p>
                    </Reveal>
                    <Reveal delay={0.3}>
                        <div className="flex flex-col sm:flex-row gap-4">
                            <Button
                                className="rounded-full"
                                onClick={() => window.scrollTo({ top: window.innerHeight * 0.8, behavior: 'smooth' })}
                            >
                                Explore Session Options
                            </Button>
                            <Button
                                variant="outline"
                                className="rounded-full"
                                onClick={() => window.location.href = '/contact'}
                            >
                                Discuss Your Project
                            </Button>
                        </div>
                    </Reveal>
                </div>
            </section>

            {/* Main Content Area */}
            <div className="px-4 md:px-8 max-w-[1920px] mx-auto min-h-[80vh]">
                <AnimatePresence mode="wait">
                    {!selectedSession ? (
                        <motion.div
                            key="grid"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: 0.5 }}
                            className="flex flex-col gap-24 lg:gap-32 pb-24"
                        >

                            <div className="grid grid-cols-2 lg:grid-cols-4 gap-1">
                                {SESSIONS.map((session, index) => (
                                    <FocusGridItem
                                        key={session.id}
                                        className="w-full"
                                        onClick={() => handleSessionClick(session)}
                                    >
                                        <Reveal delay={index * 0.05} width="100%">
                                            <div className="group relative aspect-square overflow-hidden cursor-pointer bg-charcoal/5">
                                                {/* Holiday cards: a real <a href> so Google can follow it (navigation itself is handled by Link). */}
                                                {session.landingUrl && (
                                                    <Link href={session.landingUrl} className="absolute inset-0 z-10" aria-label={session.cardTitle ?? session.title} />
                                                )}
                                                <img
                                                    src={session.image}
                                                    alt={session.title}
                                                    className="object-cover w-full h-full transition-transform duration-700 group-hover:scale-105 filter grayscale group-hover:grayscale-0"
                                                    onError={(e) => {
                                                        const el = (e.target as HTMLImageElement).closest<HTMLElement>('.group');
                                                        if (el) el.style.display = 'none';
                                                    }}
                                                />
                                                <div className="absolute inset-0 bg-black/20 group-hover:bg-black/40 transition-colors duration-500" />

                                                <div className="absolute inset-0 p-4 md:p-8 flex flex-col justify-end">
                                                    <h3 className="text-cream font-serif text-xl md:text-4xl italic opacity-90 group-hover:translate-x-2 transition-transform duration-500">
                                                        {session.cardTitle ?? session.title}
                                                    </h3>
                                                    <p className="hidden md:block text-cream/80 text-sm mt-2 opacity-0 group-hover:opacity-100 transition-opacity duration-500 translate-y-4 group-hover:translate-y-0">
                                                        View Catalog &rarr;
                                                    </p>
                                                </div>
                                            </div>
                                        </Reveal>
                                    </FocusGridItem>
                                ))}
                                {/* Fills the rest of the last row (7 standard + 2 holiday tiles = 9 in a 4-column grid). */}
                                <Link
                                        href="/contact"
                                        className="group relative flex aspect-square lg:aspect-auto lg:col-span-3 overflow-hidden bg-charcoal p-4 md:p-8 flex-col justify-end"
                                    >
                                        <p className="text-cream/60 text-xs md:text-sm uppercase tracking-widest mb-2 md:mb-3">Something else in mind?</p>
                                        <h3 className="text-cream font-serif text-xl md:text-4xl italic opacity-90 group-hover:translate-x-2 transition-transform duration-500">
                                            Ask about something custom
                                        </h3>
                                        <p className="text-cream/80 text-sm mt-2 md:mt-3 group-hover:translate-x-2 transition-transform duration-500">
                                            Tell us your idea &rarr;
                                        </p>
                                    </Link>
                            </div>

                            {/* Process Section */}
                            <section className="px-6 max-w-7xl mx-auto w-full">
                                <Reveal>
                                    <h2 className="font-serif text-4xl md:text-5xl mb-12 md:mb-16 text-center">
                                        The <span className="italic text-charcoal/60">Process</span>
                                    </h2>
                                </Reveal>

                                <div className="grid grid-cols-1 md:grid-cols-5 gap-12 md:gap-4 relative">
                                    {PROCESS_STEPS.map((step, i) => (
                                        <Reveal key={i} delay={0.2 + (i * 0.1)} className="h-full" width="100%">
                                            <div className="flex flex-col items-center text-center relative h-full group">
                                                <div className="w-12 h-12 rounded-full bg-charcoal text-cream flex items-center justify-center font-serif text-xl italic mb-6 shadow-lg ring-4 ring-cream z-10">
                                                    {i + 1}
                                                </div>
                                                {i < PROCESS_STEPS.length - 1 && (
                                                    <>
                                                        <div className="hidden md:flex absolute top-4 -right-1/2 w-full justify-center items-center z-0 text-charcoal/20">
                                                            <ArrowRight size={24} strokeWidth={1} />
                                                        </div>
                                                        <div className="md:hidden absolute -bottom-10 left-1/2 -translate-x-1/2 text-charcoal/20">
                                                            <ArrowDown size={24} strokeWidth={1} />
                                                        </div>
                                                    </>
                                                )}
                                                <h3 className="uppercase tracking-widest font-bold text-xs mb-3 text-charcoal min-h-[20px]">{step.title}</h3>
                                                <p className="text-sm text-charcoal/70 leading-relaxed max-w-[200px]">{step.description}</p>
                                            </div>
                                        </Reveal>
                                    ))}
                                </div>
                            </section>

                            {/* Contact Form Section */}
                            <section className="px-6 max-w-4xl mx-auto w-full pt-12 md:pt-24">
                                <div className="bg-white p-8 md:p-12 rounded-2xl shadow-sm border border-charcoal/5">
                                    <Reveal>
                                        <div className="text-center mb-10">
                                            <h2 className="font-serif text-3xl md:text-4xl mb-4">Have Questions?</h2>
                                            <p className="text-charcoal/60">Send us a message and we'll help you plan your perfect session.</p>
                                        </div>
                                    </Reveal>

                                    <Reveal delay={0.1}>
                                        <PhotoshootContactForm />
                                    </Reveal>
                                </div>
                            </section>

                        </motion.div>
                    ) : (
                        <motion.div
                            key="detail"
                            initial={{ opacity: 0, y: 50 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={{ opacity: 0, y: 50 }}
                            transition={{ duration: 0.5 }}
                            ref={detailRef}
                            className="max-w-7xl mx-auto"
                        >
                            {/* Detail Navigation */}
                            <div className="mb-12 flex items-center gap-4">
                                <button
                                    onClick={handleBack}
                                    className="flex items-center gap-2 text-sm uppercase tracking-widest hover:opacity-60 transition-opacity"
                                >
                                    <ArrowLeft size={16} /> Back to Options
                                </button>
                            </div>

                            <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 lg:gap-24">

                                {/* Left Column: Info & Booking */}
                                <div className="lg:col-span-5 order-2 lg:order-1">
                                    <Reveal>
                                        <h2 className="font-serif text-5xl md:text-6xl mb-6">
                                            {selectedSession.title} <span className="italic block text-4xl md:text-5xl mt-2 text-charcoal/60">Session</span>
                                        </h2>
                                    </Reveal>

                                    <Reveal delay={0.1}>
                                        <p className="text-lg leading-relaxed text-charcoal/80 mb-8 border-l-2 border-charcoal/20 pl-6">
                                            {selectedSession.description} Included in this basic package is a {selectedSession.duration} guided session with our senior photographer and {editCount(selectedSession)} professionally retouched high-resolution images.
                                        </p>
                                    </Reveal>

                                    <Reveal delay={0.2}>
                                        <div className="space-y-4 mb-10">
                                            {[
                                                `${selectedSession.duration} Studio Session`,
                                                `${editCount(selectedSession)} Retouched Images`,
                                                `${STANDARD_PACKAGE.outfits} Outfit`,
                                                `${STANDARD_PACKAGE.backdrops} Backdrop`,
                                                ...(peopleText(selectedSession) ? [peopleText(selectedSession) as string] : []),
                                                "Professional Lighting Setup",
                                                "Online Private Gallery"
                                            ].map((feature, i) => (
                                                <div key={i} className="flex items-center gap-3">
                                                    <div className="w-5 h-5 rounded-full bg-charcoal text-cream flex items-center justify-center">
                                                        <Check size={12} />
                                                    </div>
                                                    <span className="text-sm font-medium text-charcoal">{feature}</span>
                                                </div>
                                            ))}
                                            <div className="pt-4 border-t border-charcoal/10 space-y-3">
                                                <p className="text-xs uppercase tracking-widest text-charcoal/50">Add-ons</p>
                                                <ul className="space-y-1.5">
                                                    {addonsFor(selectedSession).map((a) => (
                                                        <li key={a.id} className="text-sm text-charcoal/80">
                                                            {addonLabel(a, selectedSession)} · +${a.price}{a.minutes > 0 ? ` · +${a.minutes} min` : ''}
                                                        </li>
                                                    ))}
                                                </ul>
                                                <p className="text-xs text-charcoal/60 italic">
                                                    After you book, you'll get a short form to tell us about your shoot: your vision, who's in it, outfits and add-ons. Complex shoots or extra set-up may change the final price.
                                                </p>
                                            </div>
                                        </div>
                                    </Reveal>

                                    <Reveal delay={0.3}>
                                        <div className="p-6 bg-white border border-charcoal/5 rounded-lg mb-8 shadow-sm">
                                            <div className="flex items-center gap-4 mb-4">
                                                <div className="p-3 bg-cream rounded-full">
                                                    <Camera size={24} />
                                                </div>
                                                <div>
                                                    <p className="text-xs uppercase tracking-widest font-bold">Starting At</p>
                                                    <p className="font-serif text-3xl">${selectedSession.price}<span className="text-sm font-sans font-normal text-charcoal/50">+</span></p>
                                                </div>
                                            </div>
                                            <Button
                                                className="w-full"
                                                onClick={() => handleOpenCalendar(selectedSession)}
                                            >
                                                Reserve Your Session
                                            </Button>
                                            <p className="text-xs text-center mt-3 text-charcoal/50">
                                                Secure your spot with a 30% deposit ({formatDeposit(selectedSession.price)}).
                                            </p>
                                        </div>
                                    </Reveal>

                                    {/* Book Now CTA */}
                                    <Reveal delay={0.4}>
                                        <div className="mt-8 border border-charcoal/10 rounded-lg overflow-hidden bg-white p-6">
                                            <div className="text-center mb-4">
                                                <p className="font-serif italic text-lg">Ready to Book?</p>
                                                <p className="text-xs text-charcoal/50 mt-1">View live availability and secure your session</p>
                                            </div>
                                            <button
                                                onClick={() => {
                                                    trackBookingClick(`${selectedSession.title} Session`, selectedSession.price);
                                                    openCalendar(selectedSession.calendarUrl);
                                                }}
                                                className="
                                                    w-full flex items-center justify-center gap-3
                                                    bg-charcoal text-cream py-4 px-6 rounded-full
                                                    font-sans text-sm uppercase tracking-widest
                                                    hover:bg-charcoal/90 transition-colors
                                                    group
                                                "
                                            >
                                                <span>Check Availability</span>
                                                <ArrowRight size={16} className="group-hover:translate-x-1 transition-transform" />
                                            </button>
                                            <p className="text-xs text-center text-charcoal/40 mt-3">
                                                Opens our secure booking calendar
                                            </p>
                                        </div>
                                    </Reveal>

                                </div>

                                {/* Right Column: Horizontal Scroll Catalog */}
                                <div className="lg:col-span-7 order-1 lg:order-2">
                                    <Reveal delay={0.1} width="100%">
                                        <div className="flex flex-col gap-6">
                                            <div className="flex items-center justify-between">
                                                <h3 className="font-serif text-2xl italic">Session Portfolio</h3>
                                                <span className="text-xs uppercase tracking-widest text-charcoal/50">Scroll to view</span>
                                            </div>

                                            <div className="flex gap-6 overflow-x-auto pb-8 snap-x snap-mandatory -mr-4 md:-mr-0 pr-4 md:pr-0">
                                                {/* Dynamic Gallery for selected session */}
                                                {Array.from({ length: selectedSession.galleryCount }).map((_, i) => (
                                                    <div key={i} className="shrink-0 w-[280px] md:w-[350px] aspect-[3/4] snap-center overflow-hidden">
                                                        <img
                                                            src={getSessionImg(selectedSession.id, i + 1)}
                                                            alt={`${selectedSession.title} Example ${i + 1}`}
                                                            className="w-full h-full object-cover hover:scale-105 transition-transform duration-700"
                                                            onError={(e) => {
                                                                const el = (e.target as HTMLImageElement).parentElement;
                                                                if (el) el.style.display = 'none';
                                                            }}
                                                        />
                                                    </div>
                                                ))}
                                                {(CHRISTMAS_EXAMPLES[selectedSession.id] ?? []).map((x) => (
                                                    <div key={x.id} className="relative shrink-0 w-[280px] md:w-[350px] aspect-[3/4] snap-center overflow-hidden">
                                                        <img
                                                            src={cloudinaryUrl(x.id, { width: 700, aspectRatio: '0.75', crop: 'fill', gravity: 'auto' })}
                                                            alt={x.alt}
                                                            loading="lazy"
                                                            className="w-full h-full object-cover hover:scale-105 transition-transform duration-700"
                                                        />
                                                        <span className="absolute left-2 top-2 px-2.5 py-1 text-[10px] uppercase tracking-[0.18em] bg-evergreen text-cream">Christmas session</span>
                                                    </div>
                                                ))}
                                                {(() => {
                                                    const r = SESSION_REVIEWS[selectedSession.id];
                                                    return r ? (
                                                        <div className="shrink-0 w-[280px] md:w-[350px] aspect-[3/4] snap-center bg-charcoal text-cream p-8 flex flex-col justify-between">
                                                            <div className="flex gap-0.5">
                                                                {Array.from({ length: 5 }).map((_, i) => (
                                                                    <Star key={i} className="w-3.5 h-3.5 text-amber-400 fill-amber-400" />
                                                                ))}
                                                            </div>
                                                            <p className="font-serif text-lg italic leading-relaxed line-clamp-[8]">
                                                                &ldquo;{r.text}&rdquo;
                                                            </p>
                                                            <div>
                                                                <p className="text-xs font-bold uppercase tracking-widest">— {r.author}</p>
                                                                <p className="text-[10px] uppercase tracking-widest opacity-50 mt-0.5">{r.role}</p>
                                                            </div>
                                                        </div>
                                                    ) : null;
                                                })()}
                                            </div>
                                        </div>
                                    </Reveal>
                                </div>

                            </div>
                        </motion.div>
                    )}
                </AnimatePresence>
            </div>

            {/* Session Calendar Modal */}
            <SessionCalendarModal
                session={calendarSession}
                isOpen={isCalendarOpen}
                onClose={handleCloseCalendar}
            />

            {/* Footer */}
            <Footer />
        </div>
    );
};

export default PhotoshootPage;
